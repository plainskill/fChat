package relay

import (
	"database/sql"
	"encoding/json"
	"time"

	_ "modernc.org/sqlite"
)

type Storage struct {
	db *sql.DB
}

func NewStorage(dbPath string) (*Storage, error) {
	db, err := sql.Open("sqlite", dbPath+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)

	_, err = db.Exec(`
		CREATE TABLE IF NOT EXISTS messages (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			user_pubkey TEXT NOT NULL,
			room_id TEXT NOT NULL,
			data TEXT NOT NULL,
			timestamp INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_messages_user_room_ts ON messages(user_pubkey, room_id, timestamp);
	`)
	if err != nil {
		db.Close()
		return nil, err
	}

	return &Storage{db: db}, nil
}

func (s *Storage) StoreMessage(userPubkey, roomID string, data json.RawMessage, ts int64) error {
	_, err := s.db.Exec(
		"INSERT INTO messages (user_pubkey, room_id, data, timestamp) VALUES (?, ?, ?, ?)",
		userPubkey, roomID, string(data), ts,
	)
	return err
}

func (s *Storage) StoreForSubscribers(subscriberPubkeys []string, roomID string, data json.RawMessage, ts int64) {
	for _, pk := range subscriberPubkeys {
		if err := s.StoreMessage(pk, roomID, data, ts); err != nil {
			continue
		}
	}
}

func (s *Storage) GetMessages(userPubkey, roomID string, since int64) ([]json.RawMessage, error) {
	rows, err := s.db.Query(
		"SELECT data FROM messages WHERE user_pubkey = ? AND room_id = ? AND timestamp > ? ORDER BY timestamp",
		userPubkey, roomID, since,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var messages []json.RawMessage
	for rows.Next() {
		var data string
		if err := rows.Scan(&data); err != nil {
			return nil, err
		}
		messages = append(messages, json.RawMessage(data))
	}
	return messages, nil
}

func (s *Storage) EvictOlderThan(maxAge time.Duration) (int64, error) {
	cutoff := time.Now().Add(-maxAge).UnixMilli()
	result, err := s.db.Exec("DELETE FROM messages WHERE timestamp < ?", cutoff)
	if err != nil {
		return 0, err
	}
	return result.RowsAffected()
}

func (s *Storage) Close() error {
	return s.db.Close()
}
