"""Ending a run's engine when nobody waits for the run any more (Stop in the chat).

A run's engine is a Claude Code process. The AG-UI adapter library starts a
session worker for the run (ag_ui_claude_sdk's SessionWorker): a task that
connects the Claude Agent SDK's client, takes the run's prompt from its queue,
gives it to the engine and reads the turn. The library stops a worker by
queueing a shutdown, which the worker sees only between turns. A turn under way
goes on to its end first: Claude Code's retries (ten, over some three minutes),
an answer that stalled (five minutes an attempt), a tool call.

`end_engine` ends it now, through that worker and nothing else:

1. An engine that is still starting has not been given the prompt: the prompt
   is taken back from the worker's queue, so the engine never gets it and asks
   the model nothing.
2. Otherwise the engine is asked to interrupt its turn. It drops the request it
   has open at the model and makes no other, and ends the turn. It is asked
   again while the turn goes on, since an interrupt that arrives just before
   the turn begins interrupts nothing.
3. The worker then takes the shutdown, and disconnects: the SDK closes the
   engine's input, on which Claude Code exits. If it has not after 5 s the SDK
   sends it SIGTERM, and after 5 s more SIGKILL.
4. A worker that is still at its turn after all that (the engine does not
   answer) is cancelled, once, which takes it to the same disconnect.

A worker that is disconnecting already is only waited for (`closing`): a
cancellation there, its own or of a task that waits for it, would cut the
SDK's close short and leave the process running.

The process is the one the worker's own client started, reached through the
handle the SDK keeps for it: nothing is looked up by name. `_task`, `_client`
and `_input_queue` are the library's attributes, not its interface; the tests
run the library's real worker, so a version that renames them fails there
(tests/test_stop_engine.py).
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any

logger = logging.getLogger("agent")

# How long the engine has to answer an interrupt. It answers in milliseconds;
# one that doesn't is not waited for.
INTERRUPT_SECONDS = 2.0
# How long the engine has to end its turn once it is interrupted, or to finish
# starting when it was never given the prompt. Both take well under a second.
TURN_END_SECONDS = 2.0
# How long between two interrupts while the turn goes on.
INTERRUPT_AGAIN_SECONDS = 0.2
# How long the disconnect may take: the SDK's own bounds (5 s for Claude Code to
# exit, 5 s after SIGTERM, then SIGKILL), and room for its tools to be closed.
CLOSE_SECONDS = 15.0


def closing(worker: Any) -> bool:
    """
    Whether `worker` is on its way out: it has let go of its client and is
    disconnecting it, which is the SDK closing the engine's process.
    """
    task: asyncio.Task[Any] | None = getattr(worker, "_task", None)
    return task is not None and not task.done() and getattr(worker, "_client", None) is None


async def end_engine(worker: Any) -> bool:
    """
    Ends the engine of `worker` (the library's SessionWorker) and waits until
    its process is gone. False when it was still not gone after all that, for
    the caller to log; True also when there was nothing to end.

    Never raises for what the engine does or fails to do. Must not be awaited
    from a task that is being cancelled (it would be cut short like any wait):
    the adapter runs it in a task of its own.
    """
    task: asyncio.Task[Any] | None = getattr(worker, "_task", None)
    if task is None or task.done():
        return True
    # A prompt still in the queue: the worker has not taken it, so its client is
    # still connecting. Nothing else is in there yet: this runs before the
    # run's own way out queues the library's shutdown.
    queue: asyncio.Queue[Any] = worker._input_queue
    asked = queue.empty()
    while not queue.empty():
        queue.get_nowait()
    # The shutdown the worker takes next, or when its turn is over. Asking
    # twice is fine: the library asks too, on the run's way out.
    stopping = asyncio.ensure_future(worker.stop())
    loop = asyncio.get_running_loop()
    deadline = loop.time() + TURN_END_SECONDS
    while asked and not task.done() and loop.time() < deadline:
        client = getattr(worker, "_client", None)
        if client is None:
            # The worker is on its way out already.
            break
        try:
            async with asyncio.timeout(INTERRUPT_SECONDS):
                await client.interrupt()
        except Exception as err:
            # Not answering, or gone.
            logger.info("the engine did not take the interrupt: %s", type(err).__name__)
            break
        await asyncio.wait({task}, timeout=INTERRUPT_AGAIN_SECONDS)
    if not asked:
        await asyncio.wait({task}, timeout=TURN_END_SECONDS)
    # Not once the worker is on its way out: it is disconnecting, and a
    # cancellation there would cut the SDK's SIGTERM and SIGKILL short.
    if not task.done() and not closing(worker):
        task.cancel()
    done, _ = await asyncio.wait({task}, timeout=CLOSE_SECONDS)
    # Ends with the worker's task; how (its task was cancelled, say) is of no use.
    await asyncio.wait({stopping}, timeout=1.0)
    return bool(done)
