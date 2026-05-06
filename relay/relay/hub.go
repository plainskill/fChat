package relay

import (
	"encoding/json"
	"log"
	"sync"
	"time"
)

type IncomingMessage struct {
	client *Client
	data   []byte
}

type Hub struct {
	usageKey   string
	storage    *Storage
	maxMsgAge  time.Duration
	msgRate    float64
	msgBurst   int

	rooms   map[string]*Room
	roomsMu sync.RWMutex

	register   chan *Client
	unregister chan *Client
	incoming   chan *IncomingMessage

	closeCh chan struct{}
}

func NewHub(usageKey string, storage *Storage, maxMsgAge time.Duration, msgRate float64, msgBurst int) *Hub {
	return &Hub{
		usageKey:   usageKey,
		storage:    storage,
		maxMsgAge:  maxMsgAge,
		msgRate:    msgRate,
		msgBurst:   msgBurst,
		rooms:      make(map[string]*Room),
		register:   make(chan *Client),
		unregister: make(chan *Client),
		incoming:   make(chan *IncomingMessage, 256),
		closeCh:    make(chan struct{}),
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
			if h.storage != nil {
				n, err := h.storage.EvictOlderThan(h.maxMsgAge)
				if err == nil && n > 0 {
					log.Printf("evicted %d old messages", n)
				}
			}
		case <-h.closeCh:
			return
		}
	}
}

func (h *Hub) handleRegister(client *Client) {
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

	if !msg.client.authenticated {
		if msgType == "auth" {
			h.handleAuth(msg.client, envelope)
		}
		return
	}

	if !msg.client.rateLimiter.Allow() {
		resp, _ := jsonMarshal(map[string]string{"type": "rate_limited"})
		msg.client.send <- resp
		return
	}

	switch msgType {
	case "subscribe":
		h.handleSubscribe(msg.client, envelope)
	case "message":
		h.handleRoomMessage(msg.client, envelope)
	case "sync_request":
		h.handleSyncRequest(msg.client, envelope)
	case "unsubscribe":
		h.handleUnsubscribe(msg.client)
	}
}

func (h *Hub) handleAuth(client *Client, envelope map[string]json.RawMessage) {
	var pubkey, username, sig, nonce, usageKey string
	if v, ok := envelope["pubkey"]; ok {
		json.Unmarshal(v, &pubkey)
	}
	if v, ok := envelope["username"]; ok {
		json.Unmarshal(v, &username)
	}
	if v, ok := envelope["sig"]; ok {
		json.Unmarshal(v, &sig)
	}
	if v, ok := envelope["nonce"]; ok {
		json.Unmarshal(v, &nonce)
	}
	if v, ok := envelope["usageKey"]; ok {
		json.Unmarshal(v, &usageKey)
	}

	if nonce != client.nonce {
		resp, _ := jsonMarshal(map[string]string{"type": "auth_fail", "reason": "invalid_nonce"})
		client.send <- resp
		return
	}

	if h.usageKey != "" && usageKey != h.usageKey {
		resp, _ := jsonMarshal(map[string]string{"type": "auth_fail", "reason": "invalid_usage_key"})
		client.send <- resp
		return
	}

	if !VerifySignature(pubkey, sig, nonce) {
		resp, _ := jsonMarshal(map[string]string{"type": "auth_fail", "reason": "invalid_signature"})
		client.send <- resp
		return
	}

	client.authenticated = true
	client.pubkey = pubkey
	client.username = username

	resp, _ := jsonMarshal(map[string]string{"type": "auth_ok"})
	client.send <- resp
	log.Printf("client authenticated: %s (%s)", username, pubkey[:16])
}

func (h *Hub) handleSubscribe(client *Client, envelope map[string]json.RawMessage) {
	var roomID string
	if v, ok := envelope["roomId"]; ok {
		json.Unmarshal(v, &roomID)
	}
	if roomID == "" {
		return
	}

	if client.roomID != "" && client.roomID != roomID {
		h.roomsMu.RLock()
		if oldRoom, ok := h.rooms[client.roomID]; ok {
			oldRoom.unsubscribe(client)
		}
		h.roomsMu.RUnlock()
	}

	client.roomID = roomID
	room := h.getOrCreateRoom(roomID)
	room.subscribe(client)

	if h.storage != nil {
		messages, err := h.storage.GetMessages(client.pubkey, roomID, 0)
		if err == nil && len(messages) > 0 {
			resp, _ := jsonMarshal(map[string]interface{}{
				"type":     "sync_response",
				"roomId":   roomID,
				"messages": messages,
			})
			client.send <- resp
		}
	}
}

func (h *Hub) handleRoomMessage(client *Client, envelope map[string]json.RawMessage) {
	if client.roomID == "" {
		return
	}

	var message json.RawMessage
	if m, ok := envelope["message"]; ok {
		message = m
	} else {
		message = envelope["data"]
	}

	h.roomsMu.RLock()
	room, ok := h.rooms[client.roomID]
	h.roomsMu.RUnlock()
	if !ok {
		return
	}

	var msgTs struct {
		Ts int64 `json:"ts"`
	}
	json.Unmarshal(message, &msgTs)
	if msgTs.Ts == 0 {
		msgTs.Ts = time.Now().UnixMilli()
	}

	if h.storage != nil {
		subscriberPubkeys := room.subscriberPubkeys()
		go h.storage.StoreForSubscribers(subscriberPubkeys, client.roomID, message, msgTs.Ts)
	}

	broadcast, _ := jsonMarshal(map[string]interface{}{
		"type":    "message",
		"roomId": client.roomID,
		"from":    client.pubkey,
		"message": json.RawMessage(message),
	})

	room.broadcastExcept(broadcast, client)
}

func (h *Hub) handleSyncRequest(client *Client, envelope map[string]json.RawMessage) {
	var roomID string
	var since float64
	if v, ok := envelope["roomId"]; ok {
		json.Unmarshal(v, &roomID)
	}
	if v, ok := envelope["since"]; ok {
		json.Unmarshal(v, &since)
	}

	if h.storage != nil {
		messages, err := h.storage.GetMessages(client.pubkey, roomID, int64(since))
		if err == nil {
			resp, _ := jsonMarshal(map[string]interface{}{
				"type":     "sync_response",
				"roomId":   roomID,
				"messages": messages,
			})
			client.send <- resp
		}
	}
}

func (h *Hub) handleUnsubscribe(client *Client) {
	if client.roomID != "" {
		h.roomsMu.RLock()
		if room, ok := h.rooms[client.roomID]; ok {
			room.unsubscribe(client)
		}
		h.roomsMu.RUnlock()
		client.roomID = ""
	}
}

func (h *Hub) getOrCreateRoom(roomID string) *Room {
	h.roomsMu.Lock()
	defer h.roomsMu.Unlock()

	if room, ok := h.rooms[roomID]; ok {
		return room
	}

	room := NewRoom(roomID)
	h.rooms[roomID] = room
	return room
}

func (h *Hub) evictEmptyRooms() {
	h.roomsMu.Lock()
	defer h.roomsMu.Unlock()

	for id, room := range h.rooms {
		if room.isEmpty() {
			delete(h.rooms, id)
		}
	}
}

func jsonMarshal(v interface{}) ([]byte, error) {
	return json.Marshal(v)
}
