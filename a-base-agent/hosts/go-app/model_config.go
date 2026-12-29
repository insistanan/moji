package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

type ModelConfigHolder struct {
	mu   sync.RWMutex
	cfg  HostModelConfig
	path string
}

type persistedModelConfig struct {
	Config             HostModelConfig `json:"model"`
	Credential         []byte          `json:"credential,omitempty"`
	FallbackCredential []byte          `json:"fallbackCredential,omitempty"`
}

type modelConfigError struct {
	msg string
}

func (e *modelConfigError) Error() string { return e.msg }

func invalidModelConfig(msg string) error { return &modelConfigError{msg: msg} }

func (cfg *HostModelConfig) resetImageInputIfChanged(previous HostModelConfig) {
	if cfg.Protocol != previous.Protocol || cfg.Model != previous.Model || cfg.BaseURL != previous.BaseURL {
		cfg.ImageInput = ""
	}
}

func normalizeModelConfig(cfg HostModelConfig) HostModelConfig {
	cfg.Protocol = strings.TrimSpace(cfg.Protocol)
	cfg.Model = strings.TrimSpace(cfg.Model)
	cfg.FallbackModel = strings.TrimSpace(cfg.FallbackModel)
	cfg.FallbackProtocol = strings.TrimSpace(cfg.FallbackProtocol)
	cfg.FallbackBaseURL = strings.TrimSpace(cfg.FallbackBaseURL)
	cfg.FallbackAPIKey = strings.TrimSpace(cfg.FallbackAPIKey)
	cfg.BaseURL = strings.TrimSpace(cfg.BaseURL)
	cfg.APIKey = strings.TrimSpace(cfg.APIKey)
	cfg.ReasoningEffort = strings.TrimSpace(cfg.ReasoningEffort)
	cfg.ImageInput = strings.TrimSpace(cfg.ImageInput)
	return cfg
}

func validateModelConfig(cfg HostModelConfig) error {
	if cfg.ImageInput != "" && cfg.ImageInput != "yes" && cfg.ImageInput != "no" {
		return invalidModelConfig("无效的图片输入设置")
	}
	if cfg.Protocol == "" || cfg.Model == "" {
		return invalidModelConfig("请填写协议和模型")
	}
	if err := validateProtocol(cfg.Protocol, "不支持的协议"); err != nil {
		return invalidModelConfig(err.Error())
	}
	if cfg.FallbackModel == "" {
		if cfg.FallbackProtocol != "" || cfg.FallbackBaseURL != "" || cfg.FallbackAPIKey != "" {
			return invalidModelConfig("配置备用协议、地址或密钥时必须填写备用模型")
		}
	} else {
		if cfg.FallbackProtocol != "" {
			if err := validateProtocol(cfg.FallbackProtocol, "不支持的备用协议"); err != nil {
				return invalidModelConfig(err.Error())
			}
		}
		channel, err := cfg.fallbackChannel()
		if err != nil {
			return invalidModelConfig(err.Error())
		}
		if channel.protocol != cfg.Protocol || channel.baseURL != cfg.BaseURL {
			if cfg.FallbackBaseURL == "" {
				return invalidModelConfig("更换备用协议时必须填写备用服务地址")
			}
			if cfg.FallbackAPIKey == "" {
				return invalidModelConfig("配置独立备用通道时请填写备用 API Key")
			}
		} else if cfg.FallbackModel == cfg.Model {
			return invalidModelConfig("备用模型不能与主模型相同")
		}
		if cfg.FallbackAPIKey != "" && cfg.FallbackBaseURL == "" {
			return invalidModelConfig("配置独立备用密钥时必须填写备用服务地址")
		}
	}
	switch cfg.ReasoningEffort {
	case "", "off", "low", "medium", "high":
	default:
		return invalidModelConfig(fmt.Sprintf("无效的推理强度 %q", cfg.ReasoningEffort))
	}
	if cfg.ContextWindow < 0 || cfg.MaxOutputTokens < 0 {
		return invalidModelConfig("上下文窗口和最大输出 token 不能为负数")
	}
	if cfg.AutoCompactThreshold != 0 && (cfg.AutoCompactThreshold < 0.1 || cfg.AutoCompactThreshold > 0.99) {
		return invalidModelConfig("自动压缩阈值须在 10% 到 99% 之间")
	}
	return nil
}

func validateProtocol(protocol, label string) error {
	switch protocol {
	case "chat", "responses", "messages", "gemini":
		return nil
	default:
		return fmt.Errorf("%s %q", label, protocol)
	}
}

type fallbackChannel struct {
	protocol string
	baseURL  string
	apiKey   string
}

// 未显式填写的备用协议、地址和密钥沿用主模型通道。
func (cfg HostModelConfig) fallbackChannel() (fallbackChannel, error) {
	channel := fallbackChannel{
		protocol: cfg.FallbackProtocol,
		baseURL:  cfg.FallbackBaseURL,
		apiKey:   cfg.FallbackAPIKey,
	}
	if channel.protocol == "" {
		channel.protocol = cfg.Protocol
	}
	if channel.baseURL == "" {
		if channel.protocol != cfg.Protocol {
			return fallbackChannel{}, errors.New("更换备用协议时必须填写备用服务地址")
		}
		channel.baseURL = cfg.BaseURL
	}
	if channel.apiKey == "" {
		channel.apiKey = cfg.APIKey
	}
	return channel, nil
}

func loadModelConfig() (*ModelConfigHolder, error) {
	root, err := os.UserConfigDir()
	if err != nil {
		return nil, err
	}
	holder := &ModelConfigHolder{path: filepath.Join(root, "a-base-agent", "go-host-model.json")}
	raw, err := os.ReadFile(holder.path)
	if errors.Is(err, os.ErrNotExist) {
		return holder, nil
	}
	if err != nil {
		return nil, fmt.Errorf("读取宿主模型配置：%w", err)
	}
	var saved persistedModelConfig
	if err := json.Unmarshal(raw, &saved); err != nil {
		return nil, fmt.Errorf("解析宿主模型配置 %s：%w", holder.path, err)
	}
	if len(saved.Credential) > 0 {
		key, err := openModelCredential(saved.Credential)
		if err != nil {
			return nil, fmt.Errorf("读取宿主模型密钥 %s：%w", holder.path, err)
		}
		saved.Config.APIKey = string(key)
	}
	if len(saved.FallbackCredential) > 0 {
		key, err := openModelCredential(saved.FallbackCredential)
		if err != nil {
			return nil, fmt.Errorf("读取备用模型密钥 %s：%w", holder.path, err)
		}
		saved.Config.FallbackAPIKey = string(key)
	}
	holder.cfg = saved.Config
	return holder, nil
}

func (h *ModelConfigHolder) Get() HostModelConfig {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.cfg
}

func (h *ModelConfigHolder) Public() PublicModelConfig {
	return h.Get().public()
}

func (h *ModelConfigHolder) Update(next HostModelConfig) (PublicModelConfig, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	next = normalizeModelConfig(next)
	if next.APIKey == "" {
		if next.BaseURL != h.cfg.BaseURL || next.Protocol != h.cfg.Protocol {
			return PublicModelConfig{}, invalidModelConfig("更换协议或服务地址时请重新填写 API Key")
		}
		next.APIKey = h.cfg.APIKey
	}
	if next.FallbackModel != "" && next.FallbackAPIKey == "" {
		prevChannel, prevErr := h.cfg.fallbackChannel()
		nextChannel, nextErr := next.fallbackChannel()
		if nextErr != nil {
			return PublicModelConfig{}, invalidModelConfig(nextErr.Error())
		}
		channelChanged := prevErr != nil ||
			prevChannel.protocol != nextChannel.protocol ||
			prevChannel.baseURL != nextChannel.baseURL
		if channelChanged {
			if nextChannel.protocol != next.Protocol || nextChannel.baseURL != next.BaseURL {
				return PublicModelConfig{}, invalidModelConfig("更换备用模型通道时请重新填写备用 API Key")
			}
			next.FallbackAPIKey = ""
		} else {
			next.FallbackAPIKey = h.cfg.FallbackAPIKey
		}
	}
	if err := validateModelConfig(next); err != nil {
		return PublicModelConfig{}, err
	}
	if next.APIKey == "" {
		return PublicModelConfig{}, errMissingModelKey
	}
	credential, err := sealModelCredential([]byte(next.APIKey))
	if err != nil {
		return PublicModelConfig{}, fmt.Errorf("保护宿主模型密钥：%w", err)
	}
	var fallbackCredential []byte
	if next.FallbackAPIKey != "" {
		fallbackCredential, err = sealModelCredential([]byte(next.FallbackAPIKey))
		if err != nil {
			return PublicModelConfig{}, fmt.Errorf("保护备用模型密钥：%w", err)
		}
	}
	saved := persistedModelConfig{Config: next, Credential: credential, FallbackCredential: fallbackCredential}
	saved.Config.APIKey = ""
	saved.Config.FallbackAPIKey = ""
	raw, err := json.MarshalIndent(saved, "", "  ")
	if err != nil {
		return PublicModelConfig{}, err
	}
	if err := os.MkdirAll(filepath.Dir(h.path), 0o700); err != nil {
		return PublicModelConfig{}, fmt.Errorf("写入宿主模型配置：%w", err)
	}
	if err := replaceFile(h.path, raw, 0o600); err != nil {
		return PublicModelConfig{}, fmt.Errorf("写入宿主模型配置：%w", err)
	}
	h.cfg = next
	return next.public(), nil
}

var errMissingModelKey = errors.New("请先在模型设置中填写 API Key")
