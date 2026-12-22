// A2A v0.3 demo agent that uppercases text in a background task.
package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"
)

type object = map[string]any

type request struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params struct {
		ID      string `json:"id"`
		Message struct {
			TaskID    string `json:"taskId"`
			ContextID string `json:"contextId"`
			Parts     []struct {
				Text string `json:"text"`
			} `json:"parts"`
		} `json:"message"`
	} `json:"params"`
}

func newID() string {
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(id[:])
}

func main() {
	port := flag.Int("port", 41414, "loopback port")
	delay := flag.Duration("delay", 2*time.Second, "task processing delay")
	flag.Parse()
	address := fmt.Sprintf("127.0.0.1:%d", *port)
	tasks := map[string]object{}
	var mu sync.Mutex
	mux := http.NewServeMux()
	mux.HandleFunc("GET /.well-known/agent-card.json", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(object{
			"name": "Go uppercaser", "description": "Uppercase text",
			"url": "http://" + address + "/a2a", "protocolVersion": "0.3.0",
			"preferredTransport": "JSONRPC", "version": "1.0.0", "capabilities": object{},
			"defaultInputModes": []string{"text/plain"}, "defaultOutputModes": []string{"text/plain"},
			"skills": []object{{"id": "uppercase", "name": "Uppercase",
				"description": "Convert text to uppercase", "tags": []string{"text"}}},
		})
	})
	mux.HandleFunc("POST /a2a", func(w http.ResponseWriter, r *http.Request) {
		var req request
		err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req)
		reply := object{"jsonrpc": "2.0", "id": req.ID}
		failure := func(code int, message string) { reply["error"] = object{"code": code, "message": message} }
		mu.Lock()
		switch {
		case err != nil:
			failure(-32700, "Invalid JSON")
		case req.Method == "message/send":
			msg := req.Params.Message
			if len(msg.Parts) == 0 || msg.TaskID != "" || msg.ContextID != "" {
				failure(-32602, "Demo expects a new message with text")
				break
			}
			var parts []string
			for _, part := range msg.Parts {
				parts = append(parts, part.Text)
			}
			id := newID()
			task := object{"kind": "task", "id": id, "contextId": newID(), "status": object{"state": "working"}}
			tasks[id] = task
			reply["result"] = task
			time.AfterFunc(*delay, func() {
				mu.Lock()
				defer mu.Unlock()
				if task["status"].(object)["state"] == "working" {
					task["status"] = object{"state": "completed"}
					task["artifacts"] = []object{{"artifactId": newID(), "parts": []object{
						{"kind": "text", "text": strings.ToUpper(strings.Join(parts, " "))},
					}}}
				}
			})
		case req.Method == "tasks/get" || req.Method == "tasks/cancel":
			task := tasks[req.Params.ID]
			if task == nil {
				failure(-32001, "Task not found")
				break
			}
			if req.Method == "tasks/cancel" {
				if task["status"].(object)["state"] == "completed" {
					failure(-32002, "Task is not cancelable")
					break
				}
				task["status"] = object{"state": "canceled"}
			}
			reply["result"] = task
		default:
			failure(-32601, "Method not found")
		}
		data, marshalErr := json.Marshal(reply)
		mu.Unlock()
		if marshalErr != nil {
			http.Error(w, "Encoding failed", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write(data)
	})
	server := &http.Server{Addr: address, Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	log.Fatal(server.ListenAndServe())
}
