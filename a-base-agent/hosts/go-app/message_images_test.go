package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/color"
	"image/gif"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const tinyPNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="

func TestTenOriginalUploads(t *testing.T) {
	image := uploadedImage{MimeType: "image/png", Data: tinyPNG}
	input := make([]uploadedImage, 10)
	for i := range input {
		input[i] = image
	}
	payload, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	images, err := parseUploads(payload)
	if err != nil || len(images) != 10 || images[9] != image {
		t.Fatalf("原图未完整保留: %v", err)
	}
}

func TestImageInputDisabled(t *testing.T) {
	tools, err := NewHostToolsBackend(t.TempDir(), filepath.Join(t.TempDir(), "ws.json"), false)
	if err != nil {
		t.Fatal(err)
	}
	if err := tools.bind(tools.snapshot().Selected, "demo"); err != nil {
		t.Fatal(err)
	}
	model := HostModelConfig{Protocol: "chat", Model: "text-only", APIKey: "test-only", ImageInput: "no"}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("禁用图片输入时不能向底座转发附件")
	}))
	defer upstream.Close()
	mux := http.NewServeMux()
	NewWebServer(NewSidecarClient(upstream.URL), tools, &ModelConfigHolder{cfg: model}).RegisterRoutes(mux)
	body := `{"imageInput":"yes","attachments":[{"mimeType":"image/png","data":"` + tinyPNG + `"}]}`
	req := httptest.NewRequest(http.MethodPost, "/api/host/sessions/demo/runs", strings.NewReader(body))
	res := httptest.NewRecorder()
	mux.ServeHTTP(res, req)
	if res.Code != http.StatusBadRequest || !strings.Contains(res.Body.String(), "当前模型不支持图片") {
		t.Fatalf("HTTP %d: %s", res.Code, res.Body.String())
	}
}

func TestMessageImageAccess(t *testing.T) {
	data, err := base64.StdEncoding.DecodeString(tinyPNG)
	if err != nil {
		t.Fatal(err)
	}
	tools, err := NewHostToolsBackend(t.TempDir(), filepath.Join(t.TempDir(), "ws.json"), false)
	if err != nil {
		t.Fatal(err)
	}
	if err := tools.bind(tools.snapshot().Selected, "demo"); err != nil {
		t.Fatal(err)
	}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/sessions/demo/messages/old/images/1":
			http.NotFound(w, r)
		case "/api/sessions/demo/messages/doc/images/1":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(data)
		case "/api/sessions/demo/messages/bad/images/1":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write([]byte("not a picture"))
		default:
			t.Errorf("unexpected request: %s", r.URL.Path)
		}
	}))
	defer upstream.Close()
	mux := http.NewServeMux()
	NewWebServer(NewSidecarClient(upstream.URL), tools, &ModelConfigHolder{}).RegisterRoutes(mux)
	for _, tc := range []struct {
		path, site string
		status     int
	}{
		{"demo/messages/doc/images/1", "same-origin", 200},
		{"demo/messages/doc/images/1", "cross-site", 403},
		{"unbound/messages/doc/images/1", "same-origin", 403},
		{"demo/messages/doc/images/0", "same-origin", 400},
		{"demo/messages/old/images/1", "same-origin", 404},
		{"demo/messages/bad/images/1", "same-origin", 422},
	} {
		req := httptest.NewRequest(http.MethodGet, "/api/host/sessions/"+tc.path, nil)
		req.Header.Set("Sec-Fetch-Site", tc.site)
		res := httptest.NewRecorder()
		mux.ServeHTTP(res, req)
		if res.Code != tc.status || res.Header().Get("Cache-Control") != "private, no-store" || res.Header().Get("X-Content-Type-Options") != "nosniff" {
			t.Errorf("%s: HTTP %d, %v", tc.path, res.Code, res.Header())
		}
		if tc.status == 200 && (!bytes.Equal(res.Body.Bytes(), data) || res.Header().Get("Content-Type") != "image/png") {
			t.Error("返回图片内容或 MIME 不符")
		}
	}
}

func TestWorkspaceImageScope(t *testing.T) {
	root := t.TempDir()
	tools, err := NewHostToolsBackend(root, filepath.Join(t.TempDir(), "ws.json"), false)
	if err != nil {
		t.Fatal(err)
	}
	if err := tools.bind(tools.snapshot().Selected, "demo"); err != nil {
		t.Fatal(err)
	}
	data, err := base64.StdEncoding.DecodeString(tinyPNG)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "demo.png"), data, 0600); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	tools.RegisterRoutes(mux, "test-only")
	for _, tc := range []struct {
		file, workspace string
		status          int
	}{
		{"demo.png", root, 200},
		{"../demo.png", root, 400},
		{"demo.png", t.TempDir(), 409},
	} {
		path := "/internal/tools/workspace_image?sessionId=demo&runId=run&workspace=" + url.QueryEscape(tc.workspace)
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"path":"`+tc.file+`"}`))
		req.Header.Set("Authorization", "Bearer test-only")
		res := httptest.NewRecorder()
		mux.ServeHTTP(res, req)
		if res.Code != tc.status {
			t.Fatalf("%s: HTTP %d, %s", tc.file, res.Code, res.Body.String())
		}
		if tc.status == 200 {
			var result struct{ Ref, MimeType, Data string }
			if err := json.Unmarshal(res.Body.Bytes(), &result); err != nil || !strings.HasPrefix(result.Ref, "asset-") || result.MimeType != "image/png" || result.Data != tinyPNG {
				t.Fatalf("图片索引或内容错误: %s", res.Body.String())
			}
		}
	}
}

func TestAnimatedImageBudget(t *testing.T) {
	frame := image.NewPaletted(image.Rect(0, 0, 1, 1), color.Palette{color.Black, color.White})
	animation := &gif.GIF{}
	for i := 0; i < 121; i++ {
		animation.Image = append(animation.Image, frame)
		animation.Delay = append(animation.Delay, 1)
	}
	var data bytes.Buffer
	if err := gif.EncodeAll(&data, animation); err != nil {
		t.Fatal(err)
	}
	if err := validatePicture(data.Bytes(), "image/gif"); err == nil || !strings.Contains(err.Error(), "帧数") {
		t.Fatalf("应拒绝帧数过多的 GIF，实际为 %v", err)
	}
}
