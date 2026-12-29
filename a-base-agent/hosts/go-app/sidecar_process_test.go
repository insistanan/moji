//go:build integration

package main

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

func TestManagedSidecarLifecycle(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("AGENT_DB_PATH", filepath.Join(dir, "sessions.db"))
	t.Setenv("AGENT_BLOBS_DIR", filepath.Join(dir, "blobs"))
	t.Setenv("AGENT_SKILL_ROOTS", dir)
	t.Setenv("GO_MCP_URL", "")
	occupied := httptest.NewServer(http.NotFoundHandler())
	defer occupied.Close()
	t.Setenv("AGENT_SIDECAR_PORT", strconv.Itoa(occupied.Listener.Addr().(*net.TCPAddr).Port))

	child, err := startSidecar(context.Background(), occupied.URL, "integration-test")
	if err != nil {
		t.Fatal(err)
	}
	client := &http.Client{Timeout: 3 * time.Second}
	resp, err := client.Get(child.url + "/api/sessions")
	if err != nil {
		child.stop()
		t.Fatal(err)
	}
	resp.Body.Close()
	child.stop()
	if resp.StatusCode != http.StatusOK || child.url == occupied.URL {
		t.Fatalf("unexpected sidecar at %s: HTTP %d", child.url, resp.StatusCode)
	}
	if resp, err := client.Get(child.url + "/api/sessions"); err == nil {
		resp.Body.Close()
		t.Fatal("sidecar still listening after host shutdown")
	}
}
