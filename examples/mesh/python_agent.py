"""A2A v0.3 demo agent that counts words in a background task."""

import argparse
from copy import deepcopy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from threading import Lock, Timer
from uuid import uuid4

tasks = {}
lock = Lock()


def finish(task_id, text):
    with lock:
        task = tasks[task_id]
        if task["status"]["state"] == "working":
            task["status"] = {"state": "completed"}
            task["artifacts"] = [{
                "artifactId": str(uuid4()),
                "parts": [{"kind": "text", "text": str(len(text.split()))}],
            }]


class Agent(BaseHTTPRequestHandler):
    def reply(self, payload, status=200):
        data = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path != "/.well-known/agent-card.json":
            return self.reply({}, 404)
        self.reply({
            "name": "Python word counter", "description": "Count whitespace-separated words",
            "url": f"http://127.0.0.1:{self.server.server_port}/a2a",
            "protocolVersion": "0.3.0", "preferredTransport": "JSONRPC", "version": "1.0.0",
            "capabilities": {}, "defaultInputModes": ["text/plain"],
            "defaultOutputModes": ["text/plain"],
            "skills": [{"id": "count", "name": "Count words",
                        "description": "Return a word count", "tags": ["text"]}],
        })

    def do_POST(self):
        if self.path != "/a2a":
            return self.reply({}, 404)
        request = {}
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 1024 * 1024:
                return self.reply({}, 413)
            request = json.loads(self.rfile.read(size))
            method = request["method"]
            params = request["params"]
            result, error = self.dispatch(method, params)
        except (TypeError, ValueError, KeyError):
            result, error = None, {"code": -32602, "message": "Invalid params"}
        envelope = {"jsonrpc": "2.0", "id": request.get("id") if isinstance(request, dict) else None}
        self.reply({**envelope, **({"error": error} if error else {"result": result})})

    def dispatch(self, method, params):
        with lock:
            if method == "message/send":
                message = params["message"]
                if message.get("taskId") or message.get("contextId"):
                    return None, {"code": -32602, "message": "Demo expects a new task"}
                text = " ".join(part["text"] for part in message["parts"])
                task_id = str(uuid4())
                task = {"kind": "task", "id": task_id, "contextId": str(uuid4()),
                        "status": {"state": "working"}}
                tasks[task_id] = task
                timer = Timer(self.server.delay, finish, (task_id, text))
                timer.daemon = True
                timer.start()
                return deepcopy(task), None
            if method not in ("tasks/get", "tasks/cancel"):
                return None, {"code": -32601, "message": "Method not found"}
            task = tasks.get(params["id"])
            if task is None:
                return None, {"code": -32001, "message": "Task not found"}
            if method == "tasks/cancel":
                if task["status"]["state"] not in ("working", "canceled"):
                    return None, {"code": -32002, "message": "Task is not cancelable"}
                task["status"] = {"state": "canceled"}
            return deepcopy(task), None


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=41413)
    parser.add_argument("--delay", type=float, default=2)
    args = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", args.port), Agent) as server:
        server.delay = args.delay
        server.serve_forever()
