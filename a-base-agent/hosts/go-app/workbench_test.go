package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestInternalCallbackAuth(t *testing.T) {
	tools, err := NewHostToolsBackend(t.TempDir(), filepath.Join(t.TempDir(), "workspaces.json"), false)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	tools.RegisterRoutes(mux, "callback-secret")
	for _, tc := range []struct {
		name, auth string
		status     int
	}{
		{"missing", "", http.StatusUnauthorized},
		{"wrong", "Bearer wrong", http.StatusUnauthorized},
		{"browser", "Bearer callback-secret", http.StatusForbidden},
		{"valid", "Bearer callback-secret", http.StatusOK},
	} {
		req := httptest.NewRequest(http.MethodGet, "/internal/host-info", nil)
		if tc.auth != "" {
			req.Header.Set("Authorization", tc.auth)
		}
		if tc.name == "browser" {
			req.Header.Set("Origin", "http://127.0.0.1:8080")
		}
		res := httptest.NewRecorder()
		mux.ServeHTTP(res, req)
		if res.Code != tc.status {
			t.Errorf("%s: HTTP %d, %s", tc.name, res.Code, res.Body.String())
		}
	}

	unconfigured := http.NewServeMux()
	tools.RegisterRoutes(unconfigured, "")
	res := httptest.NewRecorder()
	unconfigured.ServeHTTP(res, httptest.NewRequest(http.MethodGet, "/internal/host-info", nil))
	if res.Code != http.StatusServiceUnavailable {
		t.Fatalf("empty callback token must be rejected: HTTP %d", res.Code)
	}
}

func TestFallbackModelIndependentChannel(t *testing.T) {
	model := HostModelConfig{
		Protocol:         "chat",
		Model:            "primary",
		BaseURL:          "https://primary.invalid/v1",
		APIKey:           "primary-key",
		FallbackModel:    "secondary",
		FallbackProtocol: "messages",
		FallbackBaseURL:  "https://fallback.invalid",
		FallbackAPIKey:   "fallback-key",
	}
	client := NewSidecarClient("http://127.0.0.1:1")
	payload, err := client.runPayload(model)
	if err != nil {
		t.Fatal(err)
	}
	fallback, ok := payload["fallbackModel"].(map[string]any)
	if !ok {
		t.Fatalf("missing fallback payload: %#v", payload)
	}
	if fallback["model"] != "secondary" || fallback["protocol"] != "messages" ||
		fallback["baseUrl"] != "https://fallback.invalid" || fallback["apiKey"] != "fallback-key" {
		t.Fatalf("fallback did not keep independent channel: %#v", fallback)
	}
	if _, nested := fallback["fallbackModel"]; nested {
		t.Fatalf("fallback payload must not nest another fallback: %#v", fallback)
	}

	inherited := HostModelConfig{Protocol: "chat", Model: "primary", BaseURL: "https://primary.invalid/v1", APIKey: "primary-key", FallbackModel: "secondary"}
	inheritedFallback, err := fallbackModelConfig(inherited)
	if err != nil {
		t.Fatal(err)
	}
	if inheritedFallback.Protocol != "chat" || inheritedFallback.BaseURL != inherited.BaseURL || inheritedFallback.APIKey != "primary-key" {
		t.Fatalf("fallback should inherit primary channel: %#v", inheritedFallback)
	}
	if _, err := client.runPayload(HostModelConfig{Protocol: "chat", Model: "primary", APIKey: "k", FallbackModel: "secondary", FallbackProtocol: "messages"}); err == nil {
		t.Fatal("invalid fallback channel must fail payload construction")
	}

	if err := validateModelConfig(HostModelConfig{Protocol: "chat", Model: "primary", APIKey: "k", FallbackModel: "secondary", FallbackProtocol: "messages"}); err == nil {
		t.Fatal("changing fallback protocol without explicit base URL must be rejected")
	}
	if err := validateModelConfig(HostModelConfig{Protocol: "chat", Model: "primary", APIKey: "k", FallbackModel: "secondary", FallbackBaseURL: "https://fallback.invalid"}); err == nil {
		t.Fatal("independent fallback channel without API key must be rejected")
	}
}

func TestCLIImageInputFollowsPrimaryModel(t *testing.T) {
	model := HostModelConfig{Protocol: "chat", Model: "first", BaseURL: "https://primary.invalid/v1", ImageInput: "yes"}
	holder := &ModelConfigHolder{path: filepath.Join(t.TempDir(), "model.json"), cfg: model}
	handleCLIModelCommand([]string{"set", model.Protocol, model.Model, model.BaseURL, "test-only"}, holder)
	if current := holder.Get(); current.APIKey != "test-only" || current.ImageInput != "yes" {
		t.Fatal("仅修改密钥时应保留原模型的图片输入设置")
	}
	handleCLIModelCommand([]string{"set", model.Protocol, "second", model.BaseURL, "test-only"}, holder)
	if current := holder.Public(); current.Model != "second" || current.ImageInput != "" {
		t.Fatal("切换模型后图片输入应恢复为尚未确认")
	}
}

func TestModelConfigUpdateFallbackCredential(t *testing.T) {
	holder := &ModelConfigHolder{path: filepath.Join(t.TempDir(), "model.json")}
	primary := HostModelConfig{Protocol: "chat", Model: "primary", BaseURL: "https://primary.invalid/v1", APIKey: "primary-key"}
	if _, err := holder.Update(primary); err != nil {
		t.Fatal(err)
	}
	withFallback := primary
	withFallback.FallbackModel = "secondary"
	withFallback.FallbackProtocol = "messages"
	withFallback.FallbackBaseURL = "https://fallback.invalid"
	withFallback.FallbackAPIKey = "fallback-key"
	public, err := holder.Update(withFallback)
	if err != nil {
		t.Fatal(err)
	}
	if !public.HasFallbackAPIKey || public.FallbackProtocol != "messages" || public.FallbackBaseURL != "https://fallback.invalid" {
		t.Fatalf("unexpected fallback config: %#v", public)
	}

	reuse := withFallback
	reuse.FallbackAPIKey = ""
	if _, err := holder.Update(reuse); err != nil {
		t.Fatal(err)
	}
	if holder.Get().FallbackAPIKey != "fallback-key" {
		t.Fatal("fallback key should be reused for the unchanged channel")
	}

	changed := reuse
	changed.FallbackBaseURL = "https://other-fallback.invalid"
	if _, err := holder.Update(changed); err == nil {
		t.Fatal("changing fallback channel without a new key must fail")
	}

	cleared := primary
	cleared.FallbackProtocol = ""
	cleared.FallbackBaseURL = ""
	cleared.FallbackAPIKey = ""
	cleared.FallbackModel = ""
	if _, err := holder.Update(cleared); err != nil {
		t.Fatal(err)
	}
	if holder.Get().FallbackModel != "" || holder.Get().FallbackAPIKey != "" {
		t.Fatalf("fallback config not cleared: %#v", holder.Get())
	}
}

func TestWorkspaceBinding(t *testing.T) {
	path := filepath.Join(t.TempDir(), "workspaces.json")
	a, b := t.TempDir(), t.TempDir()
	s, err := openWorkspaces(path, a, false)
	if err != nil {
		t.Fatal(err)
	}
	id := s.snapshot().Selected
	if err = s.bind(id, "alpha"); err != nil {
		t.Fatal(err)
	}
	if _, err = s.selectPath(filepath.Join(a, ".")); err != nil {
		t.Fatal(err)
	}
	w, err := s.selectPath(b)
	if err != nil {
		t.Fatal(err)
	}
	s, err = openWorkspaces(path, a, false)
	if err != nil {
		t.Fatal(err)
	}
	d := s.snapshot()
	if len(d.Workspaces) != 2 || d.Selected != w.ID || d.Bindings["alpha"] != id || s.bind(w.ID, "alpha") == nil {
		t.Fatal(d)
	}
	if err = s.hide(id); err != nil {
		t.Fatal(err)
	}
	if err = s.snapshot().find(id).check(); err != nil {
		t.Fatal(err)
	}
}

func TestStartRunReceipts(t *testing.T) {
	tools, err := NewHostToolsBackend(t.TempDir(), filepath.Join(t.TempDir(), "ws.json"), false)
	if err != nil {
		t.Fatal(err)
	}
	if err := tools.bind(tools.snapshot().Selected, "demo"); err != nil {
		t.Fatal(err)
	}
	model := HostModelConfig{Protocol: "chat", Model: "primary"}
	for _, tc := range []struct {
		name, body, wantError string
		upstream, web         int
	}{
		{"valid", `{"runId":"run-1"}`, "", 202, 202},
		{"missing", `{"sessionId":"demo"}`, "runId", 202, 502},
		{"blank", `{"runId":"  "}`, "runId", 202, 502},
		{"malformed", `{"runId":`, "核对运行状态", 202, 502},
		{"rejected", `{"error":"busy"}`, "busy", 409, 409},
	} {
		t.Run(tc.name, func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(tc.upstream)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer upstream.Close()
			client := NewSidecarClient(upstream.URL)
			mux := http.NewServeMux()
			NewWebServer(client, tools, &ModelConfigHolder{cfg: model}).RegisterRoutes(mux)
			started, err := client.StartRun(context.Background(), "demo", "hello", model)
			if tc.wantError == "" {
				if err != nil || started.RunID != "run-1" {
					t.Fatalf("启动回执错误: %v, %v", started, err)
				}
			} else if err == nil || !strings.Contains(err.Error(), tc.wantError) {
				t.Fatalf("期望错误包含 %q，实际为 %v", tc.wantError, err)
			}
			response := httptest.NewRecorder()
			mux.ServeHTTP(response, httptest.NewRequest("POST", "/api/host/sessions/demo/runs", strings.NewReader(`{"input":"hello"}`)))
			if response.Code != tc.web || !strings.Contains(response.Body.String(), tc.wantError) {
				t.Fatalf("HTTP %d, %s", response.Code, response.Body.String())
			}
			if tc.web == 202 && !strings.Contains(response.Body.String(), `"run-1"`) {
				t.Fatal("Web 回执丢失 runId")
			}
		})
	}
}

func TestCLIApprovalDecisions(t *testing.T) {
	for _, tc := range []struct {
		request, line, decision, feedback string
	}{
		{`{}`, "s", "approve_session", ""},
		{`{"allowSessionAutoApprove":true}`, "session", "approve_session", ""},
		{`{"allowSessionAutoApprove":false}`, "s", "", ""},
		{`{"allowSessionAutoApprove":false}`, "session", "", ""},
		{`{"allowSessionAutoApprove":false}`, "y", "approve_once", ""},
		{`{"allowSessionAutoApprove":false}`, "n: 仅使用已上传的图片", "deny", "仅使用已上传的图片"},
	} {
		var approval pendingApproval
		if err := json.Unmarshal([]byte(tc.request), &approval); err != nil {
			t.Fatal(err)
		}
		decision, feedback, ok := approval.parseDecision(tc.line)
		if ok != (tc.decision != "") || decision != tc.decision || feedback != tc.feedback {
			t.Errorf("%s %q: decision=%q feedback=%q ok=%v", tc.request, tc.line, decision, feedback, ok)
		}
	}
}

func TestWorkbenchRoutes(t *testing.T) {
	model := HostModelConfig{Model: "primary", Protocol: "chat", APIKey: "test-only", FallbackModel: "secondary"}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.RequestURI {
		case "/api/sessions/demo/runs":
			var body struct {
				HostModelConfig
				FallbackModel HostModelConfig   `json:"fallbackModel"`
				Context       string            `json:"context"`
				Attachments   []json.RawMessage `json:"attachments"`
				OutputSchema  json.RawMessage   `json:"outputSchema"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Error(err)
				return
			}
			if body.Model != "primary" || body.APIKey != model.APIKey || body.BaseURL != "" || body.FallbackModel.Model != "secondary" || body.FallbackModel.APIKey != model.APIKey {
				t.Error("运行未使用宿主通道")
			}
			if body.Context != "notes" || len(body.Attachments) != 1 || body.OutputSchema == nil || body.ReasoningEffort != "high" {
				t.Error("运行选项丢失")
			}
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{"runId":"run"}`))
			return
		case "/api/sessions/demo/traces?after=12&limit=20":
			w.WriteHeader(http.StatusOK)
		case "/api/sessions/demo/tasks/t1/cancel":
			w.WriteHeader(http.StatusOK)
		case "/api/runs/run/approve":
			var req struct {
				ApprovalModel HostModelConfig `json:"approvalModel"`
				FallbackModel HostModelConfig `json:"fallbackModel"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.ApprovalModel.APIKey != model.APIKey {
				t.Error("未携带审批恢复所需的宿主配置")
			} else if req.FallbackModel.Model != "secondary" || req.FallbackModel.APIKey != model.APIKey {
				t.Error("未携带审批恢复所需的备用模型配置")
			}
		default:
			t.Errorf("unexpected route %s", r.RequestURI)
		}
		_, _ = w.Write([]byte(`{}`))
	}))
	defer upstream.Close()
	mux := http.NewServeMux()
	tools, err := NewHostToolsBackend(t.TempDir(), filepath.Join(t.TempDir(), "ws.json"), false)
	if err != nil {
		t.Fatal(err)
	}
	if err = tools.bind(tools.snapshot().Selected, "demo"); err != nil {
		t.Fatal(err)
	}
	NewWebServer(NewSidecarClient(upstream.URL), tools, &ModelConfigHolder{cfg: model}).RegisterRoutes(mux)
	image := `{"mimeType":"image/png","data":"` + tinyPNG + `"}`
	for _, tc := range []struct {
		method, path, body string
		status             int
	}{
		{"GET", "/config", "", 200},
		{"POST", "/sessions/demo/runs", `{"apiKey":"override","baseUrl":"https://example.invalid","model":"override","context":"notes","attachments":[` + image + `],"outputSchema":{"name":"answer","schema":{"type":"object"}},"reasoningEffort":"high"}`, 202},
		{"POST", "/sessions/demo/runs", `{"attachments":[{"mimeType":"image/png","data":"` + tinyPNG + `","blobId":"other"}]}`, 400},
		{"POST", "/sessions/demo/runs", `{"attachments":[{"mimeType":"image/jpeg","data":"` + tinyPNG + `"}]}`, 400},
		{"POST", "/sessions/demo/runs", `{"attachments":[{"mimeType":"image/png","data":"AA=="}]}`, 400},
		{"POST", "/sessions/demo/runs", `{"attachments":[` + strings.Repeat(image+`,`, 10) + image + `]}`, 400},
		{"GET", "/blobs/other.png", "", 404},
		{"POST", "/runs/run/approve", `{"toolCallId":"call","decision":"deny"}`, 200},
		{"GET", "/sessions/demo/traces?after=12&limit=20", "", 200},
		{"POST", "/sessions/demo/tasks/t1/cancel", "", 200},
		{"POST", "/sessions/demo/tasks/t1/cancel", `{"reason":"stop"}`, 200},
		{"POST", "/sessions/demo/tasks/t1/cancel", `{"reason":`, 400},
		{"POST", "/sessions/demo/tasks/t1/cancel", "null", 400},
		{"POST", "/sessions/demo/tasks/t1/cancel", `{"reason":42}`, 400},
		{"POST", "/sessions/demo/tasks/t1/cancel", `{"reason":"stop"} {}`, 400},
		{"GET", "/internal/tools", "", 404},
	} {
		response := httptest.NewRecorder()
		mux.ServeHTTP(response, httptest.NewRequest(tc.method, "/api/host"+tc.path, strings.NewReader(tc.body)))
		if response.Code != tc.status || strings.Contains(response.Body.String(), model.APIKey) {
			t.Errorf("%s: HTTP %d, %s", tc.path, response.Code, response.Body.String())
		}
	}
}

func TestBranchSummaryAndForkSessionRoutes(t *testing.T) {
	model := HostModelConfig{
		Protocol: "chat",
		Model:    "primary",
		BaseURL:  "https://example.invalid/v1",
		APIKey:   "host-secret-key",
	}
	var branchCalls []map[string]any
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/sessions/demo/branch":
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Errorf("decode branch body: %v", err)
			}
			branchCalls = append(branchCalls, body)
			_, _ = w.Write([]byte(`{"session":{"id":"demo"},"activeBranch":[]}`))
		case "/api/sessions/demo/fork":
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"session":{"id":"side-1","side":{"parentSessionId":"demo","rootSessionId":"demo","depth":1}},"forkedMessageCount":2}`))
		default:
			t.Errorf("unexpected route %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()

	tools, err := NewHostToolsBackend(t.TempDir(), filepath.Join(t.TempDir(), "ws.json"), false)
	if err != nil {
		t.Fatal(err)
	}
	selectedWS := tools.snapshot().Selected
	if err = tools.bind(selectedWS, "demo"); err != nil {
		t.Fatal(err)
	}
	sidecar := NewSidecarClient(upstream.URL)
	sidecar.spaces = tools.workspaceStore
	mux := http.NewServeMux()
	NewWebServer(sidecar, tools, &ModelConfigHolder{cfg: model}).RegisterRoutes(mux)

	// 1. 不带 summarize 切分支时不携带宿主模型凭证
	res1 := httptest.NewRecorder()
	mux.ServeHTTP(res1, httptest.NewRequest(http.MethodPost, "/api/host/sessions/demo/branch", strings.NewReader(`{"leafMessageId":"m1"}`)))
	if res1.Code != http.StatusOK {
		t.Fatalf("plain branch HTTP %d: %s", res1.Code, res1.Body.String())
	}
	if _, leaked := branchCalls[0]["apiKey"]; leaked {
		t.Fatalf("plain branch should not send apiKey: %#v", branchCalls[0])
	}

	// 2. 带 summarize=true 时由 Go 侧注入模型配置与凭证
	res2 := httptest.NewRecorder()
	mux.ServeHTTP(res2, httptest.NewRequest(http.MethodPost, "/api/host/sessions/demo/branch", strings.NewReader(`{"leafMessageId":"m1","summarize":true,"customInstructions":"保留结论"}`)))
	if res2.Code != http.StatusOK {
		t.Fatalf("summarize branch HTTP %d: %s", res2.Code, res2.Body.String())
	}
	if branchCalls[1]["apiKey"] != model.APIKey || branchCalls[1]["customInstructions"] != "保留结论" {
		t.Fatalf("summarize branch payload mismatch: %#v", branchCalls[1])
	}

	// 3. fork 新建侧边会话后自动继承父会话工作区绑定
	res3 := httptest.NewRecorder()
	mux.ServeHTTP(res3, httptest.NewRequest(http.MethodPost, "/api/host/sessions/demo/fork", strings.NewReader(`{"kind":"side","title":"侧边"}`)))
	if res3.Code != http.StatusCreated {
		t.Fatalf("fork HTTP %d: %s", res3.Code, res3.Body.String())
	}
	if got := tools.snapshot().Bindings["side-1"]; got != selectedWS {
		t.Fatalf("expected side-1 bound to workspace %q, got %q", selectedWS, got)
	}
}
func TestExactEdits(t *testing.T) {
	mid := strings.Repeat("unchanged\r\n", 200000)
	raw := []byte("\ufefffirst\r\n" + mid + "last")
	start := time.Now()
	out, _, err := editText(raw, []change{{"last", "end"}, {"first\n", "start\n"}})
	t.Logf("%d bytes: %s", len(raw), time.Since(start))
	if err != nil || string(out) != "\ufeffstart\r\n"+mid+"end" {
		t.Fatal("换行或原文被改变", err)
	}
	for _, old := range []string{"unchanged", "missing", "irst"} {
		if out, _, err := editText(raw, []change{{"first", "1"}, {old, "2"}}); err == nil || out != nil {
			t.Fatalf("%s 应整批失败", old)
		}
	}
}
func TestWorkspaceSearch(t *testing.T) {
	dir := t.TempDir()
	for name, text := range map[string]string{".gitignore": "ignored.txt\n", "ignored.txt": "needle", "a.txt": "needle\nNeedle", "other.go": "needle"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(dir, "empty"), 0755); err != nil {
		t.Fatal(err)
	}
	search := func(tool, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "/internal/tools/"+tool, strings.NewReader(body))
		r.SetPathValue("workspace", dir)
		res := httptest.NewRecorder()
		new(HostToolsBackend).handleSearch(res, r)
		return res
	}
	out := search("glob", `{"pattern":"**/*"}`).Body.String()
	if strings.Contains(out, "ignored.txt") || !strings.Contains(out, "empty/") {
		t.Error(out)
	}
	out = search("grep", `{"pattern":"needle","glob":"*.txt","ignoreCase":true,"limit":1}`).Body.String()
	if !strings.Contains(out, "a.txt:1:") || !strings.Contains(out, `"truncated":true`) {
		t.Error(out)
	}
	t.Setenv("PATH", t.TempDir())
	if res := search("glob", `{"pattern":"*"}`); res.Code != 503 {
		t.Error(res.Body)
	}
}
