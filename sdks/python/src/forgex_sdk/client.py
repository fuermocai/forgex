from __future__ import annotations

import asyncio
import json
import os
import uuid
from collections.abc import AsyncIterator, Mapping, Sequence
from typing import Any


class ForgeXRpcError(RuntimeError):
    """An error returned by the ForgeX RPC process."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


class ForgeXClient:
    """Async JSONL client for a local `forgex rpc` process."""

    def __init__(
        self,
        *,
        command: Sequence[str] | None = None,
        cwd: str | os.PathLike[str] | None = None,
        config: str | os.PathLike[str] | None = None,
        session_id: str | None = None,
        permission_mode: str | None = None,
        plan_mode: bool = False,
        env: Mapping[str, str] | None = None,
        startup_timeout: float = 30.0,
    ) -> None:
        if command is None:
            executable = "forgex.cmd" if os.name == "nt" else "forgex"
            command = (executable, "rpc")
        elif not command:
            raise ValueError("command must contain an executable")

        args = list(command)
        if config is not None:
            args.extend(("--config", os.fspath(config)))
        if session_id is not None:
            args.extend(("--session", session_id))
        if permission_mode is not None:
            args.extend(("--mode", permission_mode))
        if plan_mode:
            args.append("--plan")

        self._command = args
        self._cwd = os.fspath(cwd) if cwd is not None else None
        self._env = dict(env) if env is not None else None
        self._startup_timeout = startup_timeout
        self._process: asyncio.subprocess.Process | None = None
        self._reader_task: asyncio.Task[None] | None = None
        self._pending: dict[str, asyncio.Future[dict[str, Any]]] = {}
        self._events: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()
        self._ready: asyncio.Future[dict[str, Any]] | None = None
        self._closed = False

    async def __aenter__(self) -> ForgeXClient:
        await self.start()
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, traceback: Any) -> None:
        await self.close()

    async def start(self) -> dict[str, Any]:
        if self._process is not None:
            raise RuntimeError("ForgeXClient has already been started")
        spawn_env = None
        if self._env is not None:
            spawn_env = os.environ.copy()
            spawn_env.update(self._env)
        self._process = await asyncio.create_subprocess_exec(
            *self._command,
            cwd=self._cwd,
            env=spawn_env,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=None,
            limit=64 * 1024 * 1024,
        )
        loop = asyncio.get_running_loop()
        self._ready = loop.create_future()
        self._reader_task = asyncio.create_task(self._read_stdout())
        try:
            return await asyncio.wait_for(self._ready, timeout=self._startup_timeout)
        except BaseException:
            await self.close()
            raise

    async def request(
        self,
        method: str,
        params: Mapping[str, Any] | None = None,
        *,
        timeout: float | None = None,
    ) -> Any:
        process = self._require_process()
        if process.stdin is None:
            raise RuntimeError("ForgeX RPC stdin is unavailable")
        request_id = uuid.uuid4().hex
        future: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._pending[request_id] = future
        request = {
            "type": "request",
            "id": request_id,
            "method": method,
            "params": dict(params or {}),
        }
        try:
            process.stdin.write((json.dumps(request, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8"))
            await process.stdin.drain()
            response = await asyncio.wait_for(future, timeout=timeout)
        except BaseException:
            self._pending.pop(request_id, None)
            if not future.done():
                future.cancel()
            raise
        if not response.get("ok"):
            error = response.get("error") or {}
            raise ForgeXRpcError(str(error.get("code", "RPC_ERROR")), str(error.get("message", "ForgeX RPC failed")))
        return response.get("result")

    async def ping(self) -> dict[str, Any]:
        return await self.request("ping")

    async def get_state(self) -> dict[str, Any]:
        return await self.request("get_state")

    async def run(self, message: str, *, timeout: float | None = None) -> dict[str, Any]:
        try:
            return await self.request("run", {"message": message}, timeout=timeout)
        except (asyncio.CancelledError, TimeoutError):
            try:
                await asyncio.shield(self.abort())
            except Exception:
                pass
            raise

    async def abort(self, run_id: str | None = None) -> dict[str, Any]:
        params = {"runId": run_id} if run_id is not None else {}
        return await self.request("abort", params)

    async def enqueue_input(self, message: str, mode: str = "steer") -> dict[str, Any]:
        return await self.request("enqueue_input", {"message": message, "mode": mode})

    async def list_queued_inputs(self) -> list[dict[str, Any]]:
        return await self.request("list_queued_inputs")

    async def remove_queued_input(self, item_id: str) -> dict[str, Any]:
        return await self.request("remove_queued_input", {"id": item_id})

    async def set_plan_mode(self, enabled: bool) -> dict[str, Any]:
        return await self.request("set_plan_mode", {"enabled": enabled})

    async def set_model_role(self, role: str, model_id: str | None = None) -> dict[str, Any]:
        params: dict[str, Any] = {"role": role}
        if model_id is not None:
            params["modelId"] = model_id
        return await self.request("set_model_role", params)

    async def get_messages(self, session_id: str | None = None) -> list[dict[str, Any]]:
        params = {"sessionId": session_id} if session_id is not None else {}
        return await self.request("get_messages", params)

    async def get_session_stats(self, session_id: str | None = None) -> dict[str, Any] | None:
        params = {"sessionId": session_id} if session_id is not None else {}
        return await self.request("get_session_stats", params)

    async def list_sessions(self, limit: int = 20) -> list[dict[str, Any]]:
        return await self.request("list_sessions", {"limit": limit})

    async def new_session(self) -> dict[str, Any]:
        return await self.request("new_session")

    async def open_session(self, session_id: str) -> dict[str, Any]:
        return await self.request("open_session", {"sessionId": session_id})

    async def fork_session(self, session_id: str, message_id: str | None = None) -> dict[str, Any]:
        params: dict[str, Any] = {"sessionId": session_id}
        if message_id is not None:
            params["messageId"] = message_id
        return await self.request("fork_session", params)

    async def rename_session(self, session_id: str, title: str) -> dict[str, Any]:
        return await self.request("rename_session", {"sessionId": session_id, "title": title})

    async def delete_session(self, session_id: str) -> dict[str, Any]:
        return await self.request("delete_session", {"sessionId": session_id})

    async def respond_to_approval(self, request_id: str, approved: bool) -> dict[str, Any]:
        return await self.request("approval_respond", {"requestId": request_id, "approved": approved})

    async def events(self) -> AsyncIterator[dict[str, Any]]:
        self._require_process()
        while True:
            message = await self._events.get()
            if message is None:
                return
            yield message

    async def close(self) -> None:
        if self._closed:
            return
        process = self._process
        if process is None:
            self._closed = True
            return
        if process.returncode is None:
            try:
                await self.request("shutdown", timeout=10)
            except Exception:
                if process.returncode is None:
                    process.terminate()
        self._closed = True
        try:
            await asyncio.wait_for(process.wait(), timeout=10)
        except TimeoutError:
            process.kill()
            await process.wait()
        if self._reader_task is not None:
            await asyncio.gather(self._reader_task, return_exceptions=True)

    async def _read_stdout(self) -> None:
        process = self._process
        assert process is not None and process.stdout is not None
        try:
            while True:
                line = await process.stdout.readline()
                if not line:
                    break
                try:
                    message = json.loads(line.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError) as error:
                    raise RuntimeError("ForgeX RPC emitted an invalid JSONL record") from error
                if not isinstance(message, dict):
                    raise RuntimeError("ForgeX RPC record must be a JSON object")
                if message.get("type") == "ready":
                    if self._ready is not None and not self._ready.done():
                        self._ready.set_result(message)
                elif message.get("type") == "response":
                    request_id = message.get("id")
                    future = self._pending.pop(request_id, None) if isinstance(request_id, str) else None
                    if future is not None and not future.done():
                        future.set_result(message)
                else:
                    await self._events.put(message)
        except BaseException as error:
            if self._ready is not None and not self._ready.done():
                self._ready.set_exception(error)
            for future in self._pending.values():
                if not future.done():
                    future.set_exception(error)
            self._pending.clear()
        finally:
            if self._ready is not None and not self._ready.done():
                return_code = await process.wait()
                self._ready.set_exception(RuntimeError(f"ForgeX RPC exited before ready (code {return_code})"))
            for future in self._pending.values():
                if not future.done():
                    future.set_exception(RuntimeError("ForgeX RPC process closed"))
            self._pending.clear()
            await self._events.put(None)

    def _require_process(self) -> asyncio.subprocess.Process:
        if self._closed:
            raise RuntimeError("ForgeXClient is closed")
        if self._process is None:
            raise RuntimeError("ForgeXClient has not been started")
        return self._process
