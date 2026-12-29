package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

func printSessionsSummary(raw json.RawMessage, currentID string, d directory) {
	var parsed struct {
		Sessions []struct {
			ID    string `json:"id"`
			Title string `json:"title"`
		} `json:"sessions"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		fmt.Printf("[会话列表]\n%s\n", prettyJSON(raw))
		return
	}
	fmt.Println("[会话列表]")
	for _, s := range parsed.Sessions {
		marker := "  "
		if s.ID == currentID {
			marker = "* "
		}
		title := s.Title
		if title == "" {
			title = "(未命名)"
		}
		fmt.Printf("%s%s  |  %s  |  %s\n", marker, s.ID, title, d.find(d.Bindings[s.ID]).Path)
	}
}

func handleCLIModelCommand(args []string, models *ModelConfigHolder) {
	if len(args) == 0 {
		b, _ := json.MarshalIndent(models.Public(), "", "  ")
		fmt.Printf("[当前宿主透传模型配置]\n%s\n", string(b))
		fmt.Println("设置直传: /model set <protocol> <model> <baseUrl> <apiKey> [reasoning]")
		fmt.Println("模型与密钥由 Go 宿主直传，不读取底座测试目录。")
		return
	}
	if args[0] == "set" && len(args) >= 5 {
		reasoning := "off"
		if len(args) >= 6 {
			reasoning = args[5]
		}
		previous := models.Get()
		next := previous
		next.Protocol = args[1]
		next.Model = args[2]
		next.BaseURL = args[3]
		next.resetImageInputIfChanged(previous)
		next.APIKey = args[4]
		next.ReasoningEffort = reasoning
		_, err := models.Update(next)
		if err != nil {
			fmt.Printf("[保存模型配置失败] %v\n", err)
			return
		}
		fmt.Printf("[已更新宿主模型配置] %s / %s\n", args[1], args[2])
		return
	}
	fmt.Println("用法: /model set <protocol> <model> <baseUrl> <apiKey> [reasoning]")
}

func ensureInitialSession(ctx context.Context, sidecar *SidecarClient, requestedID string) (string, error) {
	if requestedID != "" {
		_, err := sidecar.GetSession(ctx, requestedID)
		if err == nil {
			return requestedID, nil
		}
		var se *SidecarError
		if !errors.As(err, &se) || se.Status != 404 {
			return "", err
		}
		created, err := sidecar.CreateSession(ctx, createSessionRequest{
			ID: requestedID, Title: "Go 宿主工作台 (" + requestedID + ")",
		})
		return created.ID, err
	}

	raw, err := sidecar.ListSessions(ctx)
	if err != nil {
		return "", err
	}
	var parsed struct {
		Sessions []struct {
			ID string `json:"id"`
		} `json:"sessions"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return "", err
	}
	d := sidecar.spaces.snapshot()
	for _, s := range parsed.Sessions {
		if d.Bindings[s.ID] == d.Selected {
			return s.ID, nil
		}
	}
	created, err := sidecar.CreateSession(ctx, createSessionRequest{Title: "Go 宿主工作台"})
	return created.ID, err
}

func prettyJSON(raw json.RawMessage) string {
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		return string(raw)
	}
	b, _ := json.MarshalIndent(v, "", "  ")
	return string(b)
}

func printCLIHelp() {
	fmt.Println(`可用命令:
  <普通文本>              向当前会话发送提问
  /steer <内容>           运行中实时插话纠偏
  /text <回答>            回答提问时按原文提交数字或命令
  /skip                   跳过当前提问，让模型继续
  /abort                  中止当前运行
  /compact                手动压缩当前会话上下文
  /cancel-compact         取消独立压缩请求
  /tasks                  查看当前会话后台任务
  /workspace [路径]       查看或选择新会话目录
  /mode <模式> [任务]     选择 ask、code、plan、debug
  /skills [enable|disable|retry <名称>...]  管理技能
  /skill_import [路径]   导入本地技能，省略路径则从对话提炼
  /<技能名> [任务]        使用已启用的技能
  /files                  查看宿主工作区文件列表
  /session                查看当前 sessionId 与直达链接
  /sessions               列出所有会话 (含 sessionId)
  /new [--id <id>] [标题] 创建并切换到新会话
  /use <sessionId>        切换到指定已有会话
  /model                  查看或设置宿主透传模型参数
  /quit                   退出`)
}
func handleSkills(ctx context.Context, c *SidecarClient, args []string) {
	method, path := "GET", "/api/skills"
	var body any
	if len(args) > 0 {
		if args[0] == "sync" {
			method = "POST"
			path += "/sync"
		} else {
			if len(args) < 2 || (args[0] != "enable" && args[0] != "disable" && args[0] != "retry") {
				fmt.Println("/skills enable|disable|retry <名称>")
				return
			}
			method = "PATCH"
			patch := map[string]any{"names": args[1:]}
			if args[0] == "retry" {
				patch["retry"] = true
			} else {
				patch["enabled"] = args[0] == "enable"
			}
			body = patch
		}
	}
	_, data, err := c.doJSON(ctx, method, path, body)
	if err != nil {
		fmt.Println(err)
		return
	}
	fmt.Println(prettyJSON(data))
}

func uploadSkills(ctx context.Context, c *SidecarClient, path string) error {
	files := map[string][]byte{}
	err := filepath.WalkDir(path, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !d.Type().IsRegular() {
			return nil
		}
		name, err := filepath.Rel(filepath.Dir(path), p)
		if err != nil {
			return err
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		files[filepath.ToSlash(name)] = data
		return nil
	})
	if err != nil {
		return err
	}
	_, data, err := c.doJSON(ctx, "POST", "/api/skills/import", map[string]any{"files": files})
	if err == nil {
		fmt.Println(prettyJSON(data))
	}
	return err
}
