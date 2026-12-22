"""Launch separate Python, Go and Node processes and verify the MCP/A2A loop."""

from contextlib import ExitStack
import json
from pathlib import Path
import socket
from subprocess import DEVNULL, Popen, run, TimeoutExpired
from tempfile import TemporaryDirectory
import time
from urllib.error import URLError
from urllib.request import Request, urlopen

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]


def ports():
    with ExitStack() as stack:
        sockets = [stack.enter_context(socket.socket()) for _ in range(3)]
        for sock in sockets:
            sock.bind(("127.0.0.1", 0))
        return [sock.getsockname()[1] for sock in sockets]


def stop(process):
    process.terminate()
    try:
        process.wait(timeout=5)
    except TimeoutExpired:
        process.kill()
        process.wait()


def main():
    py_port, go_port, mesh_port = ports()
    with ExitStack() as stack:
        tmp = Path(stack.enter_context(TemporaryDirectory()))
        binary = tmp / "go-agent"
        run(["go", "build", "-o", binary, HERE / "go_agent.go"], check=True)
        peers = {name: {"url": f"http://127.0.0.1:{port}/a2a"}
                 for name, port in (("python", py_port), ("go", go_port))}
        config = tmp / "peers.json"
        config.write_text(json.dumps(peers))
        commands = [
            ["python3", HERE / "python_agent.py", "--port", str(py_port)],
            [binary, "-port", str(go_port)],
            ["node", ROOT / "bin/a2a-bridge.mjs", "mesh", "--config", config, "--port", str(mesh_port)],
        ]
        for command in commands:
            process = Popen(command, stdout=DEVNULL)
            stack.callback(stop, process)
        endpoint = f"http://127.0.0.1:{mesh_port}/mcp"
        request_id = 0

        def rpc(method, params=None):
            nonlocal request_id
            request_id += 1
            payload = {"jsonrpc": "2.0", "method": method, "params": params or {}}
            if not method.startswith("notifications/"):
                payload["id"] = request_id
            req = Request(endpoint, json.dumps(payload).encode(), {
                "Content-Type": "application/json", "Accept": "application/json, text/event-stream",
                "MCP-Protocol-Version": "2025-11-25",
            })
            with urlopen(req, timeout=3) as reply:
                if method.startswith("notifications/"):
                    assert reply.status == 202
                    return
                envelope = json.load(reply)
            assert envelope["id"] == request_id, envelope
            return envelope["result"]

        def tool(name, **args):
            result = rpc("tools/call", {"name": name, "arguments": args})
            assert not result.get("isError"), result
            return json.loads(result["content"][0]["text"])

        def eventually(action):
            for _ in range(80):
                try:
                    result = action()
                    if result is not None:
                        return result
                except URLError:
                    pass
                time.sleep(0.1)
            raise AssertionError("Timed out waiting for service or task")

        assert eventually(lambda: rpc("initialize", {"protocolVersion": "2025-11-25"}))["protocolVersion"] == "2025-11-25"
        rpc("notifications/initialized")
        assert len(rpc("tools/list")["tools"]) == 5
        assert set(tool("a2a_list_agents")["agents"]) == {"go", "python"}

        def discover(agent):
            result = rpc("tools/call", {"name": "a2a_agent_card", "arguments": {"agent": agent}})
            if not result.get("isError"):
                return json.loads(result["content"][0]["text"])

        def exercise(agent, text, expected):
            card = eventually(lambda: discover(agent))
            assert card["protocolVersion"] == "0.3.0" and card["skills"]
            task = tool("a2a_send", agent=agent, text=text)
            task_id = task["id"]
            status = tool("a2a_task_get", agent=agent, taskId=task_id)
            assert status["status"]["state"] == "working", status

            def completed():
                current = tool("a2a_task_get", agent=agent, taskId=task_id)
                if current["status"]["state"] == "completed":
                    return current["artifacts"][0]["parts"][0]["text"]

            output = eventually(completed)
            assert output == expected, output
            canceled = tool("a2a_send", agent=agent, text="cancel this task")["id"]
            assert tool("a2a_task_cancel", agent=agent, taskId=canceled)["status"]["state"] == "canceled"
            assert tool("a2a_task_get", agent=agent, taskId=canceled)["status"]["state"] == "canceled"
            print(f"{agent}: discovery, send, working, completed, artifact and cancel passed")
            return output

        go_output = exercise("go", "one two three", "ONE TWO THREE")
        python_output = exercise("python", go_output, "3")
        reverse = tool("a2a_send", agent="go", text=f"word count: {python_output}")

        def reverse_artifact():
            task = tool("a2a_task_get", agent="go", taskId=reverse["id"])
            if task["status"]["state"] == "completed":
                return task["artifacts"][0]["parts"][0]["text"]

        assert eventually(reverse_artifact) == "WORD COUNT: 3"
        print("Go → Python → Go artifacts through the same MCP endpoint passed")


if __name__ == "__main__":
    main()
