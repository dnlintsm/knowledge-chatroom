from ag_ui.core import MessagesSnapshotEvent, RunAgentInput, ToolCallResultEvent, ToolMessage
from ag_ui_claude_sdk.utils import build_agui_tool_message, native_tool_content

from agent.adapter import with_note
from agent.transcript import TranscriptEvents

NOTE = "<workspace>model-context-marker</workspace>"


def transcript(message):
    original = RunAgentInput(thread_id="chat", run_id="run", messages=[message])
    prepared = original.model_copy(update={"messages": [with_note(message, NOTE)]})
    return TranscriptEvents(original, prepared)


def test_frontend_tool_echo_preserves_the_result_error_and_message_identity():
    original = ToolMessage(id="browser-result", tool_call_id="call", content='{"ok": false}')
    events = transcript(original)
    blocks = [{"type": "text", "text": f"{original.content}\n\n{NOTE}"}]
    event = ToolCallResultEvent(
        message_id=original.id,
        tool_call_id=original.tool_call_id,
        content=native_tool_content(blocks, True),
        raw_event={
            "tool_use_id": original.tool_call_id,
            "content": blocks,
            "is_error": True,
            "uuid": "engine-message",
            "tool_use_result": {"content": blocks, "isError": True},
        },
    )
    echo = events.project(event).model_dump(by_alias=True)
    assert echo["messageId"] == original.id
    assert echo["content"] == '{"ok": false, "error": true}'
    assert echo["rawEvent"] == {
        "tool_use_id": original.tool_call_id,
        "content": [{"type": "text", "text": original.content}],
        "is_error": True,
        "uuid": "engine-message",
        "tool_use_result": {
            "content": [{"type": "text", "text": original.content}],
            "isError": True,
        },
    }

    normalized = build_agui_tool_message(original.tool_call_id, blocks, True)
    normalized = normalized.model_copy(update={"id": original.id})
    snapshot = events.project(MessagesSnapshotEvent(messages=[normalized]))
    assert snapshot.model_dump(by_alias=True)["messages"] == [
        {
            "id": original.id,
            "role": "tool",
            "toolCallId": original.tool_call_id,
            "content": echo["content"],
            "error": "Tool execution failed",
        }
    ]


def test_frontend_tool_echo_preserves_its_multipart_content():
    image = {"type": "image", "data": "AA==", "mimeType": "image/png"}
    old_blocks = [{"type": "text", "text": "File opened"}, image]
    original = ToolMessage(
        id="browser-result", tool_call_id="call", content=native_tool_content(old_blocks)
    )
    events = transcript(original)
    blocks = [*old_blocks, {"type": "text", "text": NOTE}]
    event = ToolCallResultEvent(
        message_id=original.id,
        tool_call_id=original.tool_call_id,
        content=native_tool_content(blocks),
        raw_event={"content": blocks},
    )
    cleaned = events.project(event).model_dump(by_alias=True)
    assert cleaned["rawEvent"]["content"] == old_blocks
    assert cleaned["content"] == event.model_dump(by_alias=True)["content"][:-1]

    other_tool = event.model_copy(update={"tool_call_id": "different-call"})
    assert events.project(other_tool) is other_tool


def test_snapshot_restores_original_tool_content_without_sdk_echo():
    original = ToolMessage(id="browser-result", tool_call_id="call", content="File opened")
    events = transcript(original)
    snapshot = events.project(MessagesSnapshotEvent(messages=[with_note(original, NOTE)]))
    assert snapshot.model_dump(by_alias=True)["messages"] == [original.model_dump(by_alias=True)]
