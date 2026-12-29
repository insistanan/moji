package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestSubmitQuestion(t *testing.T) {
	var q pendingQuestion
	if err := json.Unmarshal([]byte(`{"runId":"run1","questionId":"q1","multiple":true,"options":[{"label":"Excel"},{"label":"CSV"}]}`), &q); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ line, expected string }{
		{"2，1", `{"selected":[1,0]}`},
		{"/text 123", `{"text":"123"}`},
		{"纯文本", `{"text":"纯文本"}`},
		{"/skip", `{"skip":true}`},
	} {
		t.Run(tc.line, func(t *testing.T) {
			sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body struct {
					QuestionID string          `json:"questionId"`
					Answer     json.RawMessage `json:"answer"`
				}
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				if r.Method != http.MethodPost || r.URL.Path != "/api/runs/run1/answer" || body.QuestionID != "q1" || string(body.Answer) != tc.expected {
					t.Errorf("%s %s, question %s, answer %s", r.Method, r.URL.Path, body.QuestionID, body.Answer)
				}
				writeJSON(w, 200, map[string]bool{"ok": true})
			}))
			defer sidecar.Close()
			if err := q.submit(context.Background(), NewSidecarClient(sidecar.URL), tc.line); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestWorkbenchAnswer(t *testing.T) {
	sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/runs/r/answer" || r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" {
			t.Error("unexpected answer route or forwarded credentials")
		}
		writeJSON(w, http.StatusConflict, map[string]string{"code": "QUESTION_EXPIRED"})
	}))
	defer sidecar.Close()
	mux := http.NewServeMux()
	ws := WebServer{sidecar: NewSidecarClient(sidecar.URL)}
	ws.registerWorkbenchRoutes(mux)
	req := httptest.NewRequest(http.MethodPost, "/api/host/runs/r/answer", strings.NewReader(`{"questionId":"q","answer":{"skip":true}}`))
	req.Header.Set("Authorization", "Bearer example")
	req.Header.Set("Cookie", "session=example")
	res := httptest.NewRecorder()
	mux.ServeHTTP(res, req)
	if res.Code != http.StatusConflict || !strings.Contains(res.Body.String(), "QUESTION_EXPIRED") {
		t.Fatalf("HTTP %d: %s", res.Code, res.Body.String())
	}
}
