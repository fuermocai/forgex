# ForgeX Python SDK

This package is a small async client for the ForgeX CLI RPC process. It does not reimplement the Agent runtime. Install ForgeX with Node.js 22.13 or later, configure a model, then install this client from the repository:

```bash
python -m pip install ./sdks/python
```

```python
import asyncio
from forgex_sdk import ForgeXClient


async def main() -> None:
    async with ForgeXClient(cwd=".") as forgex:
        state = await forgex.get_state()
        print(f"Session: {state['sessionId']}")

        events = asyncio.create_task(print_events(forgex))
        run = await forgex.run("Summarize this repository.")
        print(run["result"]["text"])

        await forgex.close()
        await events


async def print_events(forgex: ForgeXClient) -> None:
    async for message in forgex.events():
        if message["type"] == "event":
            event = message["event"]
            if event["type"] == "assistant:delta":
                print(event["text"], end="", flush=True)
        elif message["type"] == "approval_request":
            request = message["request"]
            answer = await asyncio.to_thread(input, f"Approve {request['tool']}? [y/N] ")
            await forgex.respond_to_approval(request["id"], answer.strip().lower() in {"y", "yes"})


asyncio.run(main())
```

`ForgeXClient` starts `forgex rpc` as a child process. On Windows, pass `command=["forgex.cmd", "rpc"]` if the installed CLI shim is named `forgex.cmd`; another executable can be passed through `command`.

The client exposes Agent runs, cancellation, queued input, plan mode, model roles, session listing/opening/forking/renaming/deletion, message retrieval, latest run metrics, event streaming, and approval responses. A run returns `{ "runId": ..., "result": ... }`; events arrive concurrently from `events()`.

Permission mode, model, and workspace are selected when the CLI starts. RPC approvals time out to denial. Existing hard policy denials and sandbox requirements remain active. RPC `run()` is a single Agent conversation turn and does not invoke the task Harness or quality gates. Python-defined tools and manual context compaction are not supported in this first version.
