package relay

import (
	"encoding/json"
	"sync"
	"time"
)

type IncomingMessage struct {
	client *Client
	data   []byte
}

type Hub struct {
	maxMsgAge   time.Duration
	maxRoomMsgs int

	rooms   map[string]*Room
	roomsMu sync.RWMutex

	register   chan *Client
	unregister chan *Client
	incoming   chan *IncomingMessage

	closeCh chan struct{}
}

func NewHub(maxMsgAge time.Duration, maxRoomMsgs int) *Hub {
	return &Hub{
		maxMsgAge:   maxMsgAge,
		maxRoomMsgs: maxRoomMsgs,
		rooms:       make(map[string]*Room),
		register:    make(chan *Client),
		unregister:  make(chan *Client),
		incoming:    make(chan *IncomingMessage, 256),
		closeCh:     make(chan struct{}),
	}
}

func (h *Hub) Close() {
	close(h.closeCh)
}

func (h *Hub) Run() {
	for {
		select {
		case client := <-h.register:
			h.handleRegister(client)
		case client := <-h.unregister:
			h.handleUnregister(client)
		case msg := <-h.incoming:
			h.handleMessage(msg)
		case <-h.closeCh:
			return
		}
	}
}

func (h *Hub) EvictLoop() {
	ticker := time.NewTicker(5 * time.Minute)
	defer ticker.Stop()

	for {
		select {
		case <-ticker.C:
			h.evictEmptyRooms()
		case <-h.closeCh:
			return
		}
	}
}

func (h *Hub) handleRegister(client *Client) {
	// Client will subscribe to a room via a message
}

func (h *Hub) handleUnregister(client *Client) {
	if client.roomID != "" {
		h.roomsMu.RLock()
		if room, ok := h.rooms[client.roomID]; ok {
			room.unsubscribe(client)
		}
		h.roomsMu.RUnlock()
	}
	close(client.send)
}

func (h *Hub) handleMessage(msg *IncomingMessage) {
	var envelope map[string]json.RawMessage
	if err := json.Unmarshal(msg.data, &envelope); err != nil {
		return
	}

	var msgType string
	if t, ok := envelope["type"]; ok {
		json.Unmarshal(t, &msgType)
	}

	switch msgType {
	case "subscribe":
		var roomID string
		if r, ok := envelope["roomId"]; ok {
			json.Unmarshal(r, &roomID)
		}
		if roomID == "" {
			return
		}
		if msg.client.roomID != "" && msg.client.roomID != roomID {
			h.roomsMu.RLock()
			if oldRoom, ok := h.rooms[msg.client.roomID]; ok {
				oldRoom.unsubscribe(msg.client)
			}
			h.roomsMu.RUnlock()
		}
		msg.client.roomID = roomID
		room := h.getOrCreateRoom(roomID)
		room.subscribe(msg.client)

		history := room.getHistory()
		if len(history) > 0 {
			resp, _ := json.Marshal(map[string]interface{}{
				"type":     "sync_response",
				"roomId":   roomID,
				"messages": history,
			})
			msg.client.send <- resp
		}

	case "message":
		var message json.RawMessage
		if m, ok := envelope["message"]; ok {
			message = m
		} else {
			message = msg.data
		}

		if msg.client.roomID != "" {
			h.roomsMu.RLock()
			if room, ok := h.rooms[msg.client.roomID]; ok {
				room.broadcast(message, msg.client)
				room.store(message)
			}
			h.roomsMu.RUnlock()
		}

	case "sync_request":
		var roomID string
		var since float64
		if r, ok := envelope["roomId"]; ok {
			json.Unmarshal(r, &roomID)
		}
		if s, ok := envelope["since"]; ok {
			json.Unmarshal(s, &since)
		}
		h.roomsMu.RLock()
		if room, ok := h.rooms[roomID]; ok {
			history := room.getHistorySince(int64(since))
			resp, _ := json.Marshal(map[string]interface{}{
				"type":     "sync_response",
				"roomId":   roomID,
				"messages": history,
			})
			msg.client.send <- resp
		}
		h.roomsMu.RUnlock()
	}
}

func (h *Hub) getOrCreateRoom(roomID string) *Room {
	h.roomsMu.Lock()
	defer h.roomsMu.Unlock()

	if room, ok := h.rooms[roomID]; ok {
		return room
	}

	room := &Room{
		id:          roomID,
		maxMsgs:     h.maxRoomMsgs,
		maxMsgAge:   h.maxMsgAge,
		subscribers: make(map[*Client]struct{}),
		messages:    make([]json.RawMessage, 0, h.maxRoomMsgs),
	}
	h.rooms[roomID] = room
	return room
}

func (h *Hub) evictEmptyRooms() {
	h.roomsMu.Lock()
	defer h.roomsMu.Unlock()

	for id, room := range h.rooms {
		room.mu.Lock()
		if len(room.subscribers) == 0 {
			delete(h.rooms, id)
		}
		room.mu.Unlock()
	}
}
