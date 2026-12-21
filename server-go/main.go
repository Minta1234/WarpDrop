package main

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
)

const (
	maxPeersPerRoom = 6
	maxPayloadBytes = 32 * 1024 * 1024
	pingInterval    = 30 * time.Second
)

var (
	roomIDRe    = regexp.MustCompile(`^[A-Z2-9]{4,12}$`)
	nonRoomRe   = regexp.MustCompile(`[^A-Z2-9]`)
	private172  = regexp.MustCompile(`^172\.(1[6-9]|2\d|3[0-1])\.`)
	virtualName = regexp.MustCompile(`(?i)tailscale|zerotier|virtualbox|vbox|vmware|hyper-v|vethernet|wsl|docker|loopback|tap|tun`)

	mimeTypes = map[string]string{
		".html":        "text/html; charset=utf-8",
		".css":         "text/css; charset=utf-8",
		".js":          "text/javascript; charset=utf-8",
		".mjs":         "text/javascript; charset=utf-8",
		".json":        "application/json; charset=utf-8",
		".webmanifest": "application/manifest+json; charset=utf-8",
		".svg":         "image/svg+xml",
		".png":         "image/png",
		".jpg":         "image/jpeg",
		".jpeg":        "image/jpeg",
		".webp":        "image/webp",
		".ico":         "image/x-icon",
		".wasm":        "application/wasm",
		".woff2":       "font/woff2",
	}

	upgrader = websocket.Upgrader{
		ReadBufferSize:  64 * 1024,
		WriteBufferSize: 64 * 1024,
		CheckOrigin:     func(r *http.Request) bool { return true },
	}
)

type localIP struct {
	Name    string `json:"name"`
	Address string `json:"address"`
}

type peerInfo struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	DeviceType string `json:"deviceType"`
	JoinedAt   int64  `json:"joinedAt"`
}

type peer struct {
	id          string
	roomID      string
	name        string
	deviceType  string
	clientID    string
	clientIP    string
	userAgent   string
	fingerprint string
	joinedAt    int64
	conn        *websocket.Conn
	writeMu     sync.Mutex
}

func (p *peer) info() peerInfo {
	return peerInfo{
		ID:         p.id,
		Name:       p.name,
		DeviceType: p.deviceType,
		JoinedAt:   p.joinedAt,
	}
}

func (p *peer) sendJSON(v any) error {
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	_ = p.conn.SetWriteDeadline(time.Now().Add(15 * time.Second))
	return p.conn.WriteJSON(v)
}

func (p *peer) sendBinary(data []byte) error {
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	_ = p.conn.SetWriteDeadline(time.Now().Add(30 * time.Second))
	return p.conn.WriteMessage(websocket.BinaryMessage, data)
}

func (p *peer) sendPing() error {
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	return p.conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(10*time.Second))
}

type hub struct {
	mu        sync.RWMutex
	rooms     map[string]map[string]*peer
	roomHosts map[string]string
	roomBans  map[string]map[string]struct{}
}

func newHub() *hub {
	return &hub{
		rooms:     make(map[string]map[string]*peer),
		roomHosts: make(map[string]string),
		roomBans:  make(map[string]map[string]struct{}),
	}
}

func closeKickedConnLater(conn *websocket.Conn) {
	go func() {
		time.Sleep(80 * time.Millisecond)
		_ = conn.WriteControl(
			websocket.CloseMessage,
			websocket.FormatCloseMessage(4001, "Kicked"),
			time.Now().Add(2*time.Second),
		)
		_ = conn.Close()
	}()
}

func extractClientIP(r *http.Request) string {
	if cf := strings.TrimSpace(r.Header.Get("CF-Connecting-IP")); cf != "" {
		return cf
	}
	if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
		if first := strings.TrimSpace(strings.SplitN(xff, ",", 2)[0]); first != "" {
			return first
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil && host != "" {
		return host
	}
	return r.RemoteAddr
}

func pickNextHost(room map[string]*peer) string {
	var best *peer
	for _, candidate := range room {
		if best == nil || candidate.joinedAt < best.joinedAt {
			best = candidate
		}
	}
	if best == nil {
		return ""
	}
	return best.id
}

func (h *hub) roomCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.rooms)
}

func (h *hub) removePeer(p *peer) {
	h.removePeerWithReason(p, false)
}

func (h *hub) removePeerWithReason(p *peer, kicked bool) {
	h.mu.Lock()
	if p.roomID == "" {
		h.mu.Unlock()
		return
	}
	roomID := p.roomID
	room := h.rooms[roomID]
	if room == nil {
		p.roomID = ""
		h.mu.Unlock()
		return
	}
	delete(room, p.id)
	var others []*peer
	for _, other := range room {
		others = append(others, other)
	}
	var hostID string
	if len(room) == 0 {
		delete(h.rooms, roomID)
		delete(h.roomHosts, roomID)
		delete(h.roomBans, roomID)
	} else {
		hostID = h.roomHosts[roomID]
		if hostID == "" || hostID == p.id || room[hostID] == nil {
			hostID = pickNextHost(room)
			h.roomHosts[roomID] = hostID
		}
	}
	p.roomID = ""
	h.mu.Unlock()

	msg := map[string]any{"type": "peer-left", "peerId": p.id, "hostId": hostID}
	if kicked {
		msg["kicked"] = true
	}
	for _, other := range others {
		_ = other.sendJSON(msg)
	}
}

func (h *hub) kickPeer(p *peer, targetID string) {
	if p.roomID == "" || targetID == "" {
		return
	}
	h.mu.Lock()
	roomID := p.roomID
	room := h.rooms[roomID]
	hostID := h.roomHosts[roomID]
	var target *peer
	if room != nil {
		target = room[targetID]
	}
	if room == nil || hostID != p.id {
		h.mu.Unlock()
		_ = p.sendJSON(map[string]any{"type": "error", "message": "Only the room host can kick devices"})
		return
	}
	if target == nil || target.id == p.id {
		h.mu.Unlock()
		return
	}
	bans := h.roomBans[roomID]
	if bans == nil {
		bans = make(map[string]struct{})
		h.roomBans[roomID] = bans
	}
	if target.fingerprint != "" {
		bans[target.fingerprint] = struct{}{}
	}
	if target.clientID != "" {
		bans["cid:"+target.clientID] = struct{}{}
	}
	h.mu.Unlock()

	_ = target.sendJSON(map[string]any{
		"type": "kicked",
		"room": roomID,
		"by":   p.name,
	})
	h.removePeerWithReason(target, true)
	closeKickedConnLater(target.conn)
}

func (h *hub) joinRoom(p *peer, rawRoom, deviceName, deviceType, clientID string) {
	roomID := nonRoomRe.ReplaceAllString(strings.ToUpper(rawRoom), "")
	if !roomIDRe.MatchString(roomID) {
		_ = p.sendJSON(map[string]any{"type": "error", "message": "Invalid room code"})
		return
	}

	if p.roomID != "" && p.roomID != roomID {
		h.removePeer(p)
	}

	name := strings.TrimSpace(deviceName)
	if name == "" {
		name = "Device"
	}
	if len([]rune(name)) > 40 {
		name = string([]rune(name)[:40])
	}
	dType := "desktop"
	if deviceType == "mobile" {
		dType = "mobile"
	}
	cid := strings.TrimSpace(clientID)
	if len(cid) > 64 {
		cid = cid[:64]
	}
	fp := fmt.Sprintf("%s|%s|%s|%s", p.clientIP, p.userAgent, name, dType)

	h.mu.Lock()
	if bans := h.roomBans[roomID]; bans != nil {
		_, fpBanned := bans[fp]
		cidBanned := false
		if cid != "" {
			_, cidBanned = bans["cid:"+cid]
		}
		if fpBanned || cidBanned {
			h.mu.Unlock()
			_ = p.sendJSON(map[string]any{
				"type":    "kicked",
				"room":    roomID,
				"message": "You were removed from this room",
			})
			_ = p.sendJSON(map[string]any{
				"type":    "error",
				"message": "You were removed from this room",
			})
			closeKickedConnLater(p.conn)
			return
		}
	}

	room := h.rooms[roomID]
	if room == nil {
		room = make(map[string]*peer)
		h.rooms[roomID] = room
	}
	_, wasInRoom := room[p.id]
	if !wasInRoom && len(room) >= maxPeersPerRoom {
		h.mu.Unlock()
		_ = p.sendJSON(map[string]any{"type": "error", "message": "Room is full"})
		return
	}

	p.roomID = roomID
	p.name = name
	p.deviceType = dType
	p.clientID = cid
	p.fingerprint = fp
	p.joinedAt = time.Now().UnixMilli()

	existing := make([]peerInfo, 0, len(room))
	others := make([]*peer, 0, len(room))
	for _, other := range room {
		if other.id != p.id {
			existing = append(existing, other.info())
			others = append(others, other)
		}
	}
	room[p.id] = p
	hostID := h.roomHosts[roomID]
	if hostID == "" || room[hostID] == nil {
		hostID = p.id
		h.roomHosts[roomID] = hostID
	}
	joinedInfo := p.info()
	h.mu.Unlock()

	_ = p.sendJSON(map[string]any{
		"type":   "joined",
		"room":   roomID,
		"peerId": p.id,
		"hostId": hostID,
		"peers":  existing,
	})

	if !wasInRoom {
		notify := map[string]any{"type": "peer-joined", "peer": joinedInfo}
		for _, other := range others {
			_ = other.sendJSON(notify)
		}
	}
}

func (h *hub) getTarget(p *peer, targetID string) *peer {
	if p.roomID == "" || targetID == "" {
		return nil
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	room := h.rooms[p.roomID]
	if room == nil {
		return nil
	}
	return room[targetID]
}

func randomPeerID() string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func ipPriority(item localIP) int {
	ip := item.Address
	isVirtName := virtualName.MatchString(item.Name)
	isVirtIP := strings.HasPrefix(ip, "192.168.56.") || strings.HasPrefix(ip, "100.")
	isStdLAN := (strings.HasPrefix(ip, "192.168.") && !strings.HasPrefix(ip, "192.168.56.")) ||
		strings.HasPrefix(ip, "10.") ||
		private172.MatchString(ip)

	if isStdLAN && !isVirtName {
		return 0
	}
	if isVirtIP || isVirtName {
		return 1
	}
	return 2
}

func getLocalIPv4Addresses() []localIP {
	var out []localIP
	ifaces, err := net.Interfaces()
	if err != nil {
		return out
	}
	for _, iface := range ifaces {
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			ipNet, ok := a.(*net.IPNet)
			if !ok || ipNet.IP == nil || ipNet.IP.IsLoopback() {
				continue
			}
			v4 := ipNet.IP.To4()
			if v4 == nil {
				continue
			}
			out = append(out, localIP{Name: iface.Name, Address: v4.String()})
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		return ipPriority(out[i]) < ipPriority(out[j])
	})
	return out
}

func resolvePublicDir() string {
	if env := strings.TrimSpace(os.Getenv("PUBLIC_DIR")); env != "" {
		if abs, err := filepath.Abs(env); err == nil {
			return abs
		}
	}
	candidates := []string{"public", filepath.Join("..", "public")}
	if exe, err := os.Executable(); err == nil {
		exeDir := filepath.Dir(exe)
		candidates = append(candidates,
			filepath.Join(exeDir, "public"),
			filepath.Join(exeDir, "..", "public"),
		)
	}
	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && info.IsDir() {
			if abs, err := filepath.Abs(c); err == nil {
				return abs
			}
		}
	}
	abs, _ := filepath.Abs("public")
	return abs
}

func safeJoin(baseDir, relPath string) (string, bool) {
	cleaned := filepath.Clean(strings.TrimPrefix(relPath, "/"))
	full := filepath.Join(baseDir, cleaned)
	baseClean := filepath.Clean(baseDir)
	if full != baseClean && !strings.HasPrefix(full, baseClean+string(os.PathSeparator)) {
		return "", false
	}
	return full, true
}

func writeFileResponse(w http.ResponseWriter, r *http.Request, filePath, cacheControl string) {
	info, err := os.Stat(filePath)
	if err != nil || info.IsDir() {
		http.Error(w, "Not found", http.StatusNotFound)
		return
	}
	ext := strings.ToLower(filepath.Ext(filePath))
	if ct, ok := mimeTypes[ext]; ok {
		w.Header().Set("Content-Type", ct)
	}
	w.Header().Set("Cache-Control", cacheControl)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.ServeFile(w, r, filePath)
}

type wsEnvelope struct {
	Type       string          `json:"type"`
	Room       string          `json:"room"`
	DeviceName string          `json:"deviceName"`
	DeviceType string          `json:"deviceType"`
	ClientID   string          `json:"clientId"`
	Target     string          `json:"target"`
	Data       json.RawMessage `json:"data"`
}

func main() {
	port := strings.TrimSpace(os.Getenv("PORT"))
	if port == "" {
		port = "3000"
	}
	host := strings.TrimSpace(os.Getenv("HOST"))
	if host == "" {
		host = "0.0.0.0"
	}
	publicDir := resolvePublicDir()
	startTime := time.Now()
	h := newHub()

	ln, err := net.Listen("tcp", net.JoinHostPort(host, port))
	if err != nil {
		log.Fatalf("listen failed: %v", err)
	}
	actualPort := ln.Addr().(*net.TCPAddr).Port

	mux := http.NewServeMux()

	mux.HandleFunc("/api/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":     true,
			"mode":   "go",
			"rooms":  h.roomCount(),
			"uptime": int64(time.Since(startTime).Seconds()),
		})
	})

	mux.HandleFunc("/api/info", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"mode":     "local",
			"engine":   "go",
			"port":     actualPort,
			"localIps": getLocalIPv4Addresses(),
			"rooms":    h.roomCount(),
		})
	})

	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		conn.SetReadLimit(maxPayloadBytes)
		_ = conn.SetReadDeadline(time.Now().Add(pingInterval * 2))
		conn.SetPongHandler(func(string) error {
			return conn.SetReadDeadline(time.Now().Add(pingInterval * 2))
		})

		p := &peer{
			id:         randomPeerID(),
			name:       "Device",
			deviceType: "desktop",
			clientIP:   extractClientIP(r),
			userAgent:  r.Header.Get("User-Agent"),
			joinedAt:   time.Now().UnixMilli(),
			conn:       conn,
		}

		done := make(chan struct{})
		go func() {
			ticker := time.NewTicker(pingInterval)
			defer ticker.Stop()
			for {
				select {
				case <-ticker.C:
					if err := p.sendPing(); err != nil {
						_ = conn.Close()
						return
					}
				case <-done:
					return
				}
			}
		}()

		defer func() {
			close(done)
			h.removePeer(p)
			_ = conn.Close()
		}()

		for {
			msgType, data, err := conn.ReadMessage()
			if err != nil {
				return
			}
			_ = conn.SetReadDeadline(time.Now().Add(pingInterval * 2))

			if msgType == websocket.BinaryMessage {
				if p.roomID == "" || len(data) < 2 {
					continue
				}
				headerLen := int(binary.BigEndian.Uint16(data[:2]))
				if len(data) < 2+headerLen {
					continue
				}
				var header map[string]any
				if err := json.Unmarshal(data[2:2+headerLen], &header); err != nil {
					continue
				}
				targetID, _ := header["to"].(string)
				target := h.getTarget(p, targetID)
				if target == nil {
					continue
				}
				header["from"] = p.id
				outHeader, err := json.Marshal(header)
				if err != nil || len(outHeader) > 65535 {
					continue
				}
				payload := data[2+headerLen:]
				out := make([]byte, 2+len(outHeader)+len(payload))
				binary.BigEndian.PutUint16(out[:2], uint16(len(outHeader)))
				copy(out[2:], outHeader)
				copy(out[2+len(outHeader):], payload)
				_ = target.sendBinary(out)
				continue
			}

			if msgType != websocket.TextMessage {
				continue
			}

			var env wsEnvelope
			if err := json.Unmarshal(data, &env); err != nil || env.Type == "" {
				continue
			}

			switch env.Type {
			case "ping":
				_ = p.sendJSON(map[string]any{"type": "pong", "ts": time.Now().UnixMilli()})
			case "join":
				h.joinRoom(p, env.Room, env.DeviceName, env.DeviceType, env.ClientID)
			case "signal":
				if target := h.getTarget(p, env.Target); target != nil {
					_ = target.sendJSON(map[string]any{
						"type": "signal",
						"from": p.id,
						"data": env.Data,
					})
				}
			case "relay-msg":
				if target := h.getTarget(p, env.Target); target != nil {
					_ = target.sendJSON(map[string]any{
						"type": "relay-msg",
						"from": p.id,
						"data": env.Data,
					})
				}
			case "kick":
				h.kickPeer(p, env.Target)
			case "leave":
				h.removePeer(p)
			}
		}
	})

	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		if strings.HasPrefix(p, "/join/") {
			writeFileResponse(w, r, filepath.Join(publicDir, "index.html"), "no-cache")
			return
		}
		rel := strings.TrimPrefix(p, "/")
		if rel == "" {
			rel = "index.html"
		}
		targetPath, ok := safeJoin(publicDir, rel)
		if !ok {
			http.Error(w, "Forbidden", http.StatusForbidden)
			return
		}
		if info, err := os.Stat(targetPath); err == nil && !info.IsDir() {
			ext := strings.ToLower(filepath.Ext(targetPath))
			cache := "no-cache"
			switch ext {
			case ".png", ".svg", ".ico", ".woff2", ".webp", ".wasm":
				cache = "public, max-age=3600"
			}
			writeFileResponse(w, r, targetPath, cache)
			return
		}
		if filepath.Ext(rel) == "" {
			writeFileResponse(w, r, filepath.Join(publicDir, "index.html"), "no-cache")
			return
		}
		http.Error(w, "Not found", http.StatusNotFound)
	})

	srv := &http.Server{Handler: mux}

	fmt.Printf("READY http://127.0.0.1:%d\n", actualPort)
	fmt.Printf("WarpDrop Go server listening on http://%s:%d (public=%s)\n", host, actualPort, publicDir)

	go func() {
		sigCh := make(chan os.Signal, 1)
		signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
		<-sigCh
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	}()

	if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
		log.Fatalf("server error: %v", err)
	}
}
