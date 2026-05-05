package relay

import (
	"encoding/json"
	"sync"
	"time"
)

type Room struct {
	id          string
	maxMsgs     int
	maxMsgAge   time.Duration
	subscribers map[*Client]struct{}
	messages    []json.RawMessage
	mu          sync.Mutex
}

func (r *Room) subscribe(client *Client) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.subscribers[client] = struct{}{}
}

func (r *Room) unsubscribe(client *Client) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.subscribers, client)
}

func (r *Room) broadcast(message json.RawMessage, sender *Client) {
	r.mu.Lock()
	subscribers := make(map[*Client]struct{})
	for c := range r.subscribers {
		subscribers[c] = struct{}{}
	}
	r.mu.Unlock()

	data, err := json.Marshal(map[string]interface{}{
		"type":    "message",
		"roomId": r.id,
		"message": json.RawMessage(message),
	})
	if err != nil {
		return
	}

	for c := range subscribers {
		if c == sender {
			continue
		}
		select {
		case c.send <- data:
		default:
			r.mu.Lock()
			delete(r.subscribers, c)
			close(c.send)
			r.mu.Unlock()
		}
	}
}

func (r *Room) store(message json.RawMessage) {
	r.mu.Lock()
	defer r.mu.Unlock()

	r.messages = append(r.messages, message)
	if len(r.messages) > r.maxMsgs {
		r.messages = r.messages[len(r.messages)-r.maxMsgs:]
	}
}

func (r *Room) getHistory() []json.RawMessage {
	r.mu.Lock()
	defer r.mu.Unlock()

	history := make([]json.RawMessage, len(r.messages))
	copy(history, r.messages)
	return history
}

func (r *Room) getHistorySince(sinceTs int64) []json.RawMessage {
	r.mu.Lock()
	defer r.mu.Unlock()

	var result []json.RawMessage
	cutoff := time.UnixMilli(sinceTs)

	for _, msg := range r.messages {
		var envelope struct {
			Ts int64 `json:"ts"`
		}
		if json.Unmarshal(msg, &envelope) == nil {
			if time.UnixMilli(envelope.Ts).After(cutoff) {
				result = append(result, msg)
			}
		}
	}

	if result == nil {
		result = []json.RawMessage{}
	}
	return result
}
