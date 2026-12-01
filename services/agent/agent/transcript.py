"""The SDK's events as they should appear in the chat transcript."""

from typing import Any

from ag_ui.core import (
    BaseEvent,
    Message,
    MessagesSnapshotEvent,
    RunAgentInput,
    RunStartedEvent,
    ToolCallResultEvent,
    ToolMessage,
    UserMessage,
)
from ag_ui_claude_sdk.utils import native_tool_content


class TranscriptEvents:
    """Keep model-only additions out of the SDK's echo of the run input."""

    def __init__(self, original: RunAgentInput, prepared: RunAgentInput) -> None:
        self._messages = original.messages
        self._original = original.messages[-1] if original.messages else None
        self._prepared = prepared.messages[-1] if prepared.messages else None
        self._tool_result: ToolCallResultEvent | None = None

    def project(self, event: BaseEvent) -> BaseEvent:
        if isinstance(event, RunStartedEvent):
            return event.model_copy(
                update={
                    "input": RunAgentInput(
                        thread_id=event.thread_id,
                        run_id=event.run_id,
                        parent_run_id=event.parent_run_id,
                        messages=self._messages,
                    )
                }
            )
        if self._original is self._prepared:
            return event
        if isinstance(event, MessagesSnapshotEvent):
            return event.model_copy(
                update={"messages": [self._snapshot_message(message) for message in event.messages]}
            )
        if (
            isinstance(event, ToolCallResultEvent)
            and isinstance(self._original, ToolMessage)
            and isinstance(self._prepared, ToolMessage)
            and event.tool_call_id == self._original.tool_call_id
        ):
            self._tool_result = _tool_result(event, self._original, self._prepared)
            return self._tool_result
        return event

    def _snapshot_message(self, message: Message) -> Message:
        original = self._original
        if (
            isinstance(original, UserMessage)
            and isinstance(message, UserMessage)
            and message.id == original.id
        ):
            return message.model_copy(update={"content": original.content})
        if (
            isinstance(original, ToolMessage)
            and isinstance(message, ToolMessage)
            and message.tool_call_id == original.tool_call_id
        ):
            # An SDK tool result supplies the normalized content and its status.
            # A snapshot can also contain the original input when there was no echo.
            content = self._tool_result.content if self._tool_result else original.content
            return message.model_copy(update={"content": content})
        return message


def _tool_result(
    event: ToolCallResultEvent, original: ToolMessage, prepared: ToolMessage
) -> ToolCallResultEvent:
    raw = event.raw_event
    if not isinstance(raw, dict) or "content" not in raw:
        return event
    cleaned = _without_tool_note(raw["content"], original, prepared)
    updated = {**raw, "content": cleaned}
    if "tool_use_result" in raw:
        sdk_result = raw["tool_use_result"]
        updated["tool_use_result"] = (
            {
                **sdk_result,
                "content": _without_tool_note(sdk_result["content"], original, prepared),
            }
            if isinstance(sdk_result, dict) and "content" in sdk_result
            else _without_tool_note(sdk_result, original, prepared)
        )
    if updated == raw:
        return event
    return ToolCallResultEvent.model_validate(
        {
            **event.model_dump(exclude={"content", "raw_event"}),
            "content": (
                event.content
                if cleaned is raw["content"]
                else native_tool_content(cleaned, bool(raw.get("is_error")))
            ),
            "raw_event": updated,
        }
    )


def _without_tool_note(content: Any, original: ToolMessage, prepared: ToolMessage) -> Any:
    """Reverse the appended text in a Claude SDK tool result for the matching call."""
    if isinstance(original.content, str):
        if content == prepared.content:
            return original.content
        if isinstance(content, list) and content:
            last = content[-1]
            if (
                isinstance(last, dict)
                and last.get("type") == "text"
                and last.get("text") == prepared.content
            ):
                return [*content[:-1], {**last, "text": original.content}]
    elif isinstance(content, list) and content and isinstance(prepared.content, list):
        part = prepared.content[-1]
        if part.type == "text" and content[-1] == {"type": "text", "text": part.text}:
            return content[:-1]
    return content
