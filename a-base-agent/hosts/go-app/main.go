package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func envOrDefault(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func envIntOrDefault(key string, fallback int) int {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return n
		}
	}
	return fallback
}

func resolveCallbackToken(flagValue string, managed bool) (string, error) {
	if token := strings.TrimSpace(flagValue); token != "" {
		return token, nil
	}
	if token := strings.TrimSpace(os.Getenv("HOST_CALLBACK_TOKEN")); token != "" {
		return token, nil
	}
	raw, err := os.ReadFile(".callback-token")
	if err == nil {
		if token := strings.TrimSpace(string(raw)); token != "" {
			return token, nil
		}
		return "", errors.New(".callback-token 不能为空")
	}
	if !errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("读取宿主回调令牌失败：%w", err)
	}
	if !managed {
		return "", errors.New("外部底座需要共享回调令牌，请配置 .callback-token 或 HOST_CALLBACK_TOKEN")
	}
	var key [32]byte
	if _, err := rand.Read(key[:]); err != nil {
		return "", fmt.Errorf("生成临时回调令牌失败：%w", err)
	}
	return hex.EncodeToString(key[:]), nil
}

func main() {
	mode := flag.String("mode", envOrDefault("HOST_MODE", "web"), "Run mode: web | both | cli")
	listenAddr := flag.String("listen", envOrDefault("HOST_LISTEN", "127.0.0.1:8080"), "Host HTTP listen address")
	sidecarURL := flag.String("sidecar", envOrDefault("SIDECAR_URL", ""), "Use an external Sidecar URL instead of starting Node")
	workspaceDir := flag.String("workspace", envOrDefault("HOST_WORKSPACE_DIR", "./workspace"), "Host workspace directory")
	callbackToken := flag.String("callback-token", "", "Shared bearer token for /internal callback routes")

	protocol := flag.String("protocol", envOrDefault("HOST_MODEL_PROTOCOL", ""), "Host passthrough protocol")
	modelID := flag.String("model", envOrDefault("HOST_MODEL_ID", ""), "Host passthrough model ID")
	baseURL := flag.String("base-url", envOrDefault("HOST_MODEL_BASE_URL", ""), "Host passthrough upstream base URL")
	apiKey := flag.String("api-key", envOrDefault("HOST_MODEL_API_KEY", ""), "Host passthrough API key")
	reasoning := flag.String("reasoning", envOrDefault("HOST_MODEL_REASONING", "off"), "Reasoning effort: off|low|medium|high")
	ctxWindow := flag.Int("context-window", envIntOrDefault("HOST_MODEL_CONTEXT_WINDOW", 0), "Optional context window override")
	sessionID := flag.String("session", envOrDefault("HOST_SESSION_ID", ""), "Optional session ID to resume or create")
	flag.Parse()
	*mode = strings.ToLower(strings.TrimSpace(*mode))
	if *mode != "web" && *mode != "cli" && *mode != "both" {
		fmt.Fprintln(os.Stderr, "无效的 -mode，请使用 web、cli 或 both")
		os.Exit(2)
	}
	token, err := resolveCallbackToken(*callbackToken, *sidecarURL == "")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}

	root, err := os.UserConfigDir()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	explicitWorkspace := os.Getenv("HOST_WORKSPACE_DIR") != ""
	flag.Visit(func(f *flag.Flag) {
		if f.Name == "workspace" {
			explicitWorkspace = true
		}
	})
	tools, err := NewHostToolsBackend(*workspaceDir, filepath.Join(root, "a-base-agent", "workspaces.json"), explicitWorkspace)
	if err != nil {
		fmt.Fprintf(os.Stderr, "Failed to init host workspace: %v\n", err)
		os.Exit(1)
	}

	models, err := loadModelConfig()
	if err != nil {
		fmt.Fprintf(os.Stderr, "初始化宿主模型配置失败：%v\n", err)
		os.Exit(1)
	}
	explicit := make(map[string]bool)
	flag.Visit(func(f *flag.Flag) { explicit[f.Name] = true })
	previous := models.cfg
	for _, field := range []struct {
		flagName, envName string
		target            *string
		value             string
	}{
		{"protocol", "HOST_MODEL_PROTOCOL", &models.cfg.Protocol, *protocol},
		{"model", "HOST_MODEL_ID", &models.cfg.Model, *modelID},
		{"base-url", "HOST_MODEL_BASE_URL", &models.cfg.BaseURL, *baseURL},
		{"api-key", "HOST_MODEL_API_KEY", &models.cfg.APIKey, *apiKey},
		{"reasoning", "HOST_MODEL_REASONING", &models.cfg.ReasoningEffort, *reasoning},
	} {
		if explicit[field.flagName] || strings.TrimSpace(os.Getenv(field.envName)) != "" {
			*field.target = field.value
		}
	}
	models.cfg.resetImageInputIfChanged(previous)
	if explicit["context-window"] || strings.TrimSpace(os.Getenv("HOST_MODEL_CONTEXT_WINDOW")) != "" {
		models.cfg.ContextWindow = *ctxWindow
	}
	if strings.TrimSpace(models.cfg.Protocol) != "" || strings.TrimSpace(models.cfg.Model) != "" {
		if err := validateModelConfig(models.cfg); err != nil {
			fmt.Fprintf(os.Stderr, "宿主模型配置无效：%v\n", err)
			os.Exit(1)
		}
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := serveHost(ctx, *listenAddr, *sidecarURL, token, *mode, strings.TrimSpace(*sessionID), tools, models); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func serveHost(ctx context.Context, addr, sidecarURL, token, mode, sessionID string, tools *HostToolsBackend, models *ModelConfigHolder) error {
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		return fmt.Errorf("工作台无法监听 %s，请检查端口或用 -listen 指定其他地址：%w", addr, err)
	}
	defer listener.Close()
	callbackAddr := *listener.Addr().(*net.TCPAddr)
	if callbackAddr.IP.IsUnspecified() {
		callbackAddr.IP = net.IPv4(127, 0, 0, 1)
	}
	webURL := "http://" + callbackAddr.String()
	var childDone <-chan error
	if sidecarURL == "" {
		child, err := startSidecar(ctx, webURL, token)
		if err != nil {
			return err
		}
		defer child.stop()
		sidecarURL = child.url
		childDone = child.done
	}
	sidecar := NewSidecarClient(sidecarURL)
	mux := http.NewServeMux()
	tools.webOnly = mode == "web"
	tools.RegisterRoutes(mux, token)
	webServer := NewWebServer(sidecar, tools, models)
	webServer.RegisterRoutes(mux)

	srv := &http.Server{Handler: mux}
	serverDone := make(chan error, 1)
	go func() { serverDone <- srv.Serve(listener) }()
	ctx, cancelCLI := context.WithCancel(ctx)
	if mode == "web" {
		fmt.Printf("[Go Host] 工作台 %s (Sidecar %s)\n", webURL, sidecarURL)
	} else {
		go func() {
			runCLI(ctx, sidecar, tools, models, webURL, sessionID)
			cancelCLI()
		}()
	}
	select {
	case <-ctx.Done():
	case err = <-serverDone:
	case cause := <-childDone:
		if ctx.Err() == nil {
			err = errors.Join(errors.New("底座意外退出"), cause)
		}
	}
	cancelCLI()
	shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return errors.Join(err, srv.Shutdown(shutCtx))
}
