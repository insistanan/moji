package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// HostModelConfig holds the model routing config managed by the Go host
// and forwarded to the Agent Sidecar on each run/compaction request.
type HostModelConfig struct {
	Protocol             string  `json:"protocol,omitempty"`
	Model                string  `json:"model,omitempty"`
	FallbackModel        string  `json:"fallbackModel,omitempty"`
	FallbackProtocol     string  `json:"fallbackProtocol,omitempty"`
	FallbackBaseURL      string  `json:"fallbackBaseUrl,omitempty"`
	FallbackAPIKey       string  `json:"fallbackApiKey,omitempty"`
	BaseURL              string  `json:"baseUrl,omitempty"`
	APIKey               string  `json:"apiKey,omitempty"`
	ReasoningEffort      string  `json:"reasoningEffort,omitempty"`
	ContextWindow        int     `json:"contextWindow,omitempty"`
	MaxOutputTokens      int     `json:"maxOutputTokens,omitempty"`
	AutoCompactThreshold float64 `json:"autoCompactThreshold,omitempty"`
	ImageInput           string  `json:"imageInput,omitempty"`
}

// PublicModelConfig masks apiKey before returning to browser/CLI displays.
type PublicModelConfig struct {
	Protocol             string  `json:"protocol,omitempty"`
	Model                string  `json:"model,omitempty"`
	FallbackModel        string  `json:"fallbackModel,omitempty"`
	FallbackProtocol     string  `json:"fallbackProtocol,omitempty"`
	FallbackBaseURL      string  `json:"fallbackBaseUrl,omitempty"`
	HasFallbackAPIKey    bool    `json:"hasFallbackApiKey"`
	BaseURL              string  `json:"baseUrl,omitempty"`
	HasAPIKey            bool    `json:"hasApiKey"`
	ReasoningEffort      string  `json:"reasoningEffort,omitempty"`
	ContextWindow        int     `json:"contextWindow,omitempty"`
	MaxOutputTokens      int     `json:"maxOutputTokens,omitempty"`
	AutoCompactThreshold float64 `json:"autoCompactThreshold,omitempty"`
	ImageInput           string  `json:"imageInput,omitempty"`
}

func (cfg HostModelConfig) public() PublicModelConfig {
	return PublicModelConfig{
		Protocol:             cfg.Protocol,
		Model:                cfg.Model,
		FallbackModel:        cfg.FallbackModel,
		FallbackProtocol:     cfg.FallbackProtocol,
		FallbackBaseURL:      cfg.FallbackBaseURL,
		HasFallbackAPIKey:    cfg.FallbackAPIKey != "",
		BaseURL:              cfg.BaseURL,
		HasAPIKey:            cfg.APIKey != "",
		ReasoningEffort:      cfg.ReasoningEffort,
		ContextWindow:        cfg.ContextWindow,
		MaxOutputTokens:      cfg.MaxOutputTokens,
		AutoCompactThreshold: cfg.AutoCompactThreshold,
		ImageInput:           cfg.ImageInput,
	}
}

type SSEFrame struct {
	ID    string
	Event string
	Data  json.RawMessage
}

type SidecarError struct {
	Status int
	Code   string
	Msg    string
}

func (e *SidecarError) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("HTTP %d (%s): %s", e.Status, e.Code, e.Msg)
	}
	return fmt.Sprintf("HTTP %d: %s", e.Status, e.Msg)
}

type SidecarClient struct {
	spaces     *workspaceStore
	baseURL    string
	httpClient *http.Client
	longClient *http.Client
	sseClient  *http.Client
}

func NewSidecarClient(baseURL string) *SidecarClient {
	return &SidecarClient{
		baseURL: strings.TrimRight(baseURL, "/"),
		httpClient: &http.Client{
			Timeout: 120 * time.Second,
		},
		longClient: &http.Client{
			Timeout: 0,
		},
		sseClient: &http.Client{
			Transport: &http.Transport{
				ResponseHeaderTimeout: 15 * time.Second,
			},
		},
	}
}

func (c *SidecarClient) BaseURL() string {
	return c.baseURL
}

func (c *SidecarClient) doJSON(ctx context.Context, method, path string, reqBody any) (int, []byte, error) {
	return c.doJSONWithClient(ctx, c.httpClient, method, path, reqBody)
}

func (c *SidecarClient) doJSONWithClient(ctx context.Context, client *http.Client, method, path string, reqBody any) (int, []byte, error) {
	var bodyReader io.Reader
	if reqBody != nil {
		raw, err := json.Marshal(reqBody)
		if err != nil {
			return 0, nil, err
		}
		bodyReader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.baseURL+path, bodyReader)
	if err != nil {
		return 0, nil, err
	}
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()

	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return resp.StatusCode, nil, err
	}
	if resp.StatusCode >= 400 {
		var errObj struct {
			Code  string `json:"code"`
			Error string `json:"error"`
		}
		_ = json.Unmarshal(data, &errObj)
		msg := errObj.Error
		if msg == "" {
			msg = string(data)
		}
		return resp.StatusCode, data, &SidecarError{
			Status: resp.StatusCode,
			Code:   errObj.Code,
			Msg:    msg,
		}
	}
	return resp.StatusCode, data, nil
}

func (c *SidecarClient) ListSessions(ctx context.Context) (json.RawMessage, error) {
	_, data, err := c.doJSON(ctx, http.MethodGet, "/api/sessions", nil)
	return data, err
}

type createSessionRequest struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	WorkspaceID string `json:"workspaceId"`
}

type createdSession struct {
	ID  string
	Raw json.RawMessage
}

func (c *SidecarClient) CreateSession(ctx context.Context, req createSessionRequest) (createdSession, error) {
	d := c.spaces.snapshot()
	workspaceID := req.WorkspaceID
	if workspaceID == "" {
		workspaceID = d.Selected
	}
	if err := d.find(workspaceID).check(); err != nil {
		return createdSession{}, err
	}
	payload := struct {
		ID    string `json:"id,omitempty"`
		Title string `json:"title,omitempty"`
	}{
		ID: strings.TrimSpace(req.ID), Title: strings.TrimSpace(req.Title),
	}
	_, data, err := c.doJSON(ctx, http.MethodPost, "/api/sessions", payload)
	if err != nil {
		return createdSession{}, err
	}
	var result struct{ Session struct{ ID string } }
	if err := json.Unmarshal(data, &result); err != nil {
		return createdSession{}, fmt.Errorf("解析创建会话响应失败：%w", err)
	}
	id := result.Session.ID
	if strings.TrimSpace(id) == "" {
		return createdSession{}, fmt.Errorf("创建会话未返回 ID")
	}
	if err := c.spaces.bind(workspaceID, id); err != nil {
		return createdSession{}, fmt.Errorf("会话 %s 已创建，但绑定工作区失败：%w", id, err)
	}
	return createdSession{ID: id, Raw: data}, nil
}

func (c *SidecarClient) GetSession(ctx context.Context, id string) (json.RawMessage, error) {
	_, data, err := c.doJSON(ctx, http.MethodGet, "/api/sessions/"+url.PathEscape(id), nil)
	return data, err
}

func (c *SidecarClient) DeleteSession(ctx context.Context, id string) (json.RawMessage, error) {
	_, data, err := c.doJSON(ctx, http.MethodDelete, "/api/sessions/"+url.PathEscape(id), nil)
	if err == nil {
		var resp struct {
			Sessions []struct {
				ID string `json:"id"`
			} `json:"sessions"`
		}
		alive := map[string]struct{}{}
		hasSessions := json.Unmarshal(data, &resp) == nil && resp.Sessions != nil
		for _, item := range resp.Sessions {
			alive[item.ID] = struct{}{}
		}
		err = c.spaces.update(func(d *directory) error {
			delete(d.Bindings, id)
			if hasSessions {
				for sid := range d.Bindings {
					if _, ok := alive[sid]; !ok {
						delete(d.Bindings, sid)
					}
				}
			}
			return nil
		})
	}
	return data, err
}

type startedRun struct {
	RunID    string `json:"runId"`
	Protocol string `json:"protocol"`
	Model    string `json:"model"`
}

// 成功状态码不足以确认运行已启动，命令行和工作台都需要可追踪的 runId。
func parseStartedRun(data []byte) (startedRun, error) {
	var started startedRun
	if err := json.Unmarshal(data, &started); err != nil {
		return startedRun{}, fmt.Errorf("无法读取启动回执，请刷新会话核对运行状态（%w）", err)
	}
	if strings.TrimSpace(started.RunID) == "" {
		return startedRun{}, fmt.Errorf("启动响应缺少 runId，请刷新会话核对运行状态")
	}
	return started, nil
}

func (c *SidecarClient) StartRun(ctx context.Context, sessionID, input string, model HostModelConfig) (startedRun, error) {
	if _, err := c.spaces.session(sessionID); err != nil {
		return startedRun{}, err
	}
	payload, err := c.runPayload(model)
	if err != nil {
		return startedRun{}, err
	}
	payload["input"] = input
	_, data, err := c.doJSON(ctx, http.MethodPost, "/api/sessions/"+url.PathEscape(sessionID)+"/runs", payload)
	if err != nil {
		return startedRun{}, err
	}
	return parseStartedRun(data)
}

func (c *SidecarClient) SteerRun(ctx context.Context, sessionID string, input string, expectedRunID ...string) (json.RawMessage, error) {
	payload := map[string]string{"input": input}
	if len(expectedRunID) > 0 && expectedRunID[0] != "" {
		payload["runId"] = expectedRunID[0]
	}
	_, data, err := c.doJSON(ctx, http.MethodPost, "/api/sessions/"+url.PathEscape(sessionID)+"/steer", payload)
	return data, err
}

func (c *SidecarClient) InterruptRun(ctx context.Context, sessionID, runID, input string, model HostModelConfig) (json.RawMessage, error) {
	payload, err := c.runPayload(model)
	if err != nil {
		return nil, err
	}
	payload["input"], payload["runId"] = input, runID
	_, data, err := c.doJSONWithClient(ctx, c.longClient, http.MethodPost, "/api/sessions/"+url.PathEscape(sessionID)+"/interrupt", payload)
	return data, err
}

func (c *SidecarClient) Compact(ctx context.Context, sessionID string, model HostModelConfig) (json.RawMessage, error) {
	payload := buildModelPayload(model)
	_, data, err := c.doJSONWithClient(ctx, c.longClient, http.MethodPost, "/api/sessions/"+url.PathEscape(sessionID)+"/compact", payload)
	return data, err
}

func (c *SidecarClient) CancelCompaction(ctx context.Context, sessionID, operationID string) (json.RawMessage, error) {
	_, data, err := c.doJSON(ctx, http.MethodPost, "/api/sessions/"+url.PathEscape(sessionID)+"/compact/cancel", map[string]any{"operationId": operationID})
	return data, err
}

func (c *SidecarClient) SwitchBranch(
	ctx context.Context,
	sessionID string,
	leafMessageID *string,
	summarize bool,
	customInstructions string,
	model HostModelConfig,
) (json.RawMessage, error) {
	payload := map[string]any{"leafMessageId": leafMessageID}
	client := c.httpClient
	if summarize {
		for k, v := range buildModelPayload(model) {
			payload[k] = v
		}
		payload["summarize"] = true
		if strings.TrimSpace(customInstructions) != "" {
			payload["customInstructions"] = strings.TrimSpace(customInstructions)
		}
		client = c.longClient
	}
	_, data, err := c.doJSONWithClient(ctx, client, http.MethodPost, "/api/sessions/"+url.PathEscape(sessionID)+"/branch", payload)
	return data, err
}

func (c *SidecarClient) ForkSession(ctx context.Context, sourceSessionID string, req map[string]any) (json.RawMessage, error) {
	if _, err := c.spaces.session(sourceSessionID); err != nil {
		return nil, err
	}
	_, data, err := c.doJSON(ctx, http.MethodPost, "/api/sessions/"+url.PathEscape(sourceSessionID)+"/fork", req)
	if err != nil {
		return nil, err
	}
	var forked struct {
		Session struct {
			ID string `json:"id"`
		} `json:"session"`
	}
	if err := json.Unmarshal(data, &forked); err != nil || strings.TrimSpace(forked.Session.ID) == "" {
		return nil, fmt.Errorf("分叉响应缺少新会话 ID")
	}
	if err := c.spaces.inheritBinding(sourceSessionID, forked.Session.ID); err != nil {
		return nil, err
	}
	return data, nil
}

func (c *SidecarClient) ApproveTool(ctx context.Context, runID, toolCallID, decision, feedback string, model HostModelConfig) (json.RawMessage, error) {
	primary, fallback, err := buildModelPayloads(model)
	if err != nil {
		return nil, err
	}
	payload := map[string]any{
		"approvalModel": primary,
		"toolCallId":    toolCallID,
		"decision":      decision,
	}
	if fallback != nil {
		payload["fallbackModel"] = fallback
	}
	if feedback != "" {
		payload["feedback"] = feedback
	}
	_, data, err := c.doJSON(ctx, http.MethodPost, "/api/runs/"+url.PathEscape(runID)+"/approve", payload)
	return data, err
}

func (c *SidecarClient) AbortRun(ctx context.Context, runID string) (json.RawMessage, error) {
	_, data, err := c.doJSON(ctx, http.MethodPost, "/api/runs/"+url.PathEscape(runID)+"/abort", nil)
	return data, err
}

func (c *SidecarClient) ListTasks(ctx context.Context, sessionID string) (json.RawMessage, error) {
	_, data, err := c.doJSON(ctx, http.MethodGet, "/api/sessions/"+url.PathEscape(sessionID)+"/tasks", nil)
	return data, err
}

func (c *SidecarClient) CancelTask(ctx context.Context, sessionID, taskID, reason string) (json.RawMessage, error) {
	payload := map[string]any{}
	if reason != "" {
		payload["reason"] = reason
	}
	_, data, err := c.doJSON(ctx, http.MethodPost, "/api/sessions/"+url.PathEscape(sessionID)+"/tasks/"+url.PathEscape(taskID)+"/cancel", payload)
	return data, err
}

func (c *SidecarClient) runPayload(model HostModelConfig) (map[string]any, error) {
	primary, fallback, err := buildModelPayloads(model)
	if err != nil {
		return nil, err
	}
	if fallback != nil {
		primary["fallbackModel"] = fallback
	}
	return primary, nil
}

func buildModelPayloads(model HostModelConfig) (map[string]any, map[string]any, error) {
	primary := buildModelPayload(model)
	if model.FallbackModel == "" {
		return primary, nil, nil
	}
	fallback, err := fallbackModelConfig(model)
	if err != nil {
		return nil, nil, err
	}
	return primary, buildModelPayload(fallback), nil
}

func fallbackModelConfig(model HostModelConfig) (HostModelConfig, error) {
	channel, err := model.fallbackChannel()
	if err != nil {
		return HostModelConfig{}, err
	}
	fallback := model
	fallback.ImageInput = ""
	fallback.FallbackModel = ""
	fallback.FallbackProtocol = ""
	fallback.FallbackBaseURL = ""
	fallback.FallbackAPIKey = ""
	fallback.Model = model.FallbackModel
	fallback.Protocol = channel.protocol
	fallback.BaseURL = channel.baseURL
	fallback.APIKey = channel.apiKey
	return fallback, nil
}

func buildModelPayload(m HostModelConfig) map[string]any {
	payload := map[string]any{}
	if m.Protocol != "" {
		payload["protocol"] = m.Protocol
	}
	if m.Model != "" {
		payload["model"] = m.Model
	}
	if m.BaseURL != "" {
		payload["baseUrl"] = m.BaseURL
	}
	if m.APIKey != "" {
		payload["apiKey"] = m.APIKey
	}
	if m.ReasoningEffort != "" {
		payload["reasoningEffort"] = m.ReasoningEffort
	}
	if m.ContextWindow > 0 {
		payload["contextWindow"] = m.ContextWindow
	}
	if m.ImageInput != "" {
		payload["imageInput"] = m.ImageInput == "yes"
	}
	if m.MaxOutputTokens > 0 {
		payload["maxOutputTokens"] = m.MaxOutputTokens
	}
	if m.AutoCompactThreshold > 0 {
		payload["autoCompactThreshold"] = m.AutoCompactThreshold
	}
	return payload
}

// OpenSessionEvents 发起会话 SSE 上游连接；调用方负责关闭响应体。
func (c *SidecarClient) OpenSessionEvents(ctx context.Context, sessionID, lastEventID string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/api/sessions/"+url.PathEscape(sessionID)+"/events", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "text/event-stream")
	if lastEventID != "" {
		req.Header.Set("Last-Event-ID", lastEventID)
	}
	return c.sseClient.Do(req)
}

// SubscribeEvents connects to Sidecar SSE stream and emits parsed SSE frames until ctx is cancelled or EOF.
func (c *SidecarClient) SubscribeEvents(ctx context.Context, sessionID, lastEventID string, onFrame func(SSEFrame)) error {
	resp, err := c.OpenSessionEvents(ctx, sessionID, lastEventID)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 400 {
		body, _ := io.ReadAll(resp.Body)
		return fmt.Errorf("SSE connect failed: HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 64*1024), 8*1024*1024)

	var frameID, frameEvent string
	var dataLines []string

	flushFrame := func() {
		if len(dataLines) == 0 && frameEvent == "" {
			frameID = ""
			return
		}
		joined := strings.Join(dataLines, "\n")
		onFrame(SSEFrame{
			ID:    frameID,
			Event: frameEvent,
			Data:  json.RawMessage(joined),
		})
		frameID = ""
		frameEvent = ""
		dataLines = nil
	}

	for scanner.Scan() {
		line := strings.TrimRight(scanner.Text(), "\r")
		if line == "" {
			flushFrame()
			continue
		}
		if strings.HasPrefix(line, ":") {
			// SSE comment / heartbeat (: ping)
			continue
		}
		if strings.HasPrefix(line, "id:") {
			frameID = strings.TrimSpace(strings.TrimPrefix(line, "id:"))
		} else if strings.HasPrefix(line, "event:") {
			frameEvent = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		} else if strings.HasPrefix(line, "data:") {
			val := strings.TrimPrefix(line, "data:")
			val = strings.TrimPrefix(val, " ")
			dataLines = append(dataLines, val)
		}
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	flushFrame()
	return io.EOF
}
