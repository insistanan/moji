package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"
)

type pendingApproval struct {
	RunID                   string          `json:"runId"`
	ToolCallID              string          `json:"toolCallId"`
	ToolName                string          `json:"toolName"`
	Input                   json.RawMessage `json:"input"`
	AllowSessionAutoApprove *bool           `json:"allowSessionAutoApprove"`
}

func (p pendingApproval) allowsSessionApproval() bool {
	return p.AllowSessionAutoApprove == nil || *p.AllowSessionAutoApprove
}

func (p pendingApproval) parseDecision(line string) (decision, feedback string, ok bool) {
	switch {
	case line == "y" || line == "yes":
		return "approve_once", "", true
	case (line == "s" || line == "session") && p.allowsSessionApproval():
		return "approve_session", "", true
	case line == "n" || line == "no":
		return "deny", "", true
	case strings.HasPrefix(line, "n:"):
		return "deny", strings.TrimSpace(strings.TrimPrefix(line, "n:")), true
	default:
		return "", "", false
	}
}

func (p pendingApproval) printRequest() {
	fmt.Printf("\n[等待人工审批] 工具=%s 参数=%s\n", p.ToolName, p.Input)
	if p.ToolName == "workspace_image" {
		fmt.Println("允许后会读取这张图片，图片内容可能发送至模型服务并保留在对话历史中。")
	} else if p.ToolName == "workspace_image_ref" {
		fmt.Println("允许后会读取并保存图片供对话展示，模型只收到图片引用。")
	}
}

func runCLI(ctx context.Context, sidecar *SidecarClient, tools *HostToolsBackend, models *ModelConfigHolder, webURL, requestedSessionID string) {
	fmt.Println("===================================================")
	fmt.Println("  Go Host Application (CLI + Web Workbench)")
	fmt.Printf("  Sidecar : %s\n", sidecar.BaseURL())
	fmt.Printf("  Web UI  : %s\n", webURL)
	fmt.Println("  Commands: /help  /model  /workspace [dir]  /session  /sessions  /new  /use <id>")
	fmt.Println("            /steer <msg>  /abort  /compact  /tasks  /files   /quit")
	fmt.Println("===================================================")

	sessionID, err := ensureInitialSession(ctx, sidecar, requestedSessionID)
	dir := tools.snapshot()
	nextWorkspace := dir.Bindings[sessionID]
	if nextWorkspace == "" {
		nextWorkspace = dir.Selected
	}
	if err != nil {
		fmt.Printf("初始化会话失败（底座 %s）：%v\n", sidecar.BaseURL(), err)
		return
	}
	fmt.Printf("[当前会话 sessionId] %s\n", sessionID)
	fmt.Printf("[Web 直达链接] %s/?session=%s\n", webURL, sessionID)

	lineCh := make(chan string, 16)
	eofCh := make(chan struct{})
	go func() {
		scanner := bufio.NewScanner(os.Stdin)
		scanner.Buffer(make([]byte, 16*1024), 1024*1024)
		for scanner.Scan() {
			lineCh <- scanner.Text()
		}
		close(eofCh)
	}()

	var (
		subCancel      context.CancelFunc
		frameCh        = make(chan SSEFrame, 256)
		activeRunID    string
		approval       *pendingApproval
		question       *pendingQuestion
		printedHeader  bool
		printedThink   bool
		compactCancel  context.CancelFunc
		compactID      string
		compactResults = make(chan struct {
			sessionID string
			err       error
		}, 1)
	)

	startSSE := func(sid string) {
		question = nil
		if subCancel != nil {
			subCancel()
		}
		subCtx, cancel := context.WithCancel(ctx)
		subCancel = cancel
		go func() {
			err := sidecar.SubscribeEvents(subCtx, sid, "", func(f SSEFrame) {
				select {
				case frameCh <- f:
				case <-subCtx.Done():
				}
			})
			if err != nil && !errors.Is(err, context.Canceled) {
				fmt.Printf("\n[SSE 断开] %v\n> ", err)
			}
		}()
	}

	startSSE(sessionID)
	defer func() {
		if compactCancel != nil {
			compactCancel()
		}
		if subCancel != nil {
			subCancel()
		}
	}()

	printPrompt := func() {
		if approval != nil {
			options := "y(允许一次)"
			if approval.allowsSessionApproval() {
				options += " / s(本会话放行)"
			}
			fmt.Printf("\n[审批 %s] 输入 %s / n:<拒绝原因> > ", approval.ToolName, options)
		} else if question != nil {
			question.printPrompt()
		} else if activeRunID != "" {
			// Wait silently while streaming unless user hits enter
		} else {
			fmt.Printf("\n[%s]> ", sessionID)
		}
	}

	printPrompt()

	for {
		select {
		case <-ctx.Done():
			fmt.Println("\n正在退出 CLI...")
			return
		case <-eofCh:
			fmt.Println("\n[CLI] 标准输入已关闭，保留后台工具与 Web 服务继续运行 (Ctrl+C 退出)。")
			<-ctx.Done()
			return
		case result := <-compactResults:
			if compactCancel != nil {
				compactCancel()
				compactCancel = nil
			}
			compactID = ""
			if result.err != nil {
				fmt.Printf("\n[压缩请求结束 %s] %v\n", result.sessionID, result.err)
			}
			printPrompt()

		case frame := <-frameCh:
			switch frame.Event {
			case "session_snapshot":
				var snap struct {
					Session struct {
						ID string `json:"id"`
					} `json:"session"`
					ActiveRunID     string           `json:"activeRunId"`
					PendingApproval *pendingApproval `json:"pendingApproval"`
					PendingQuestion *pendingQuestion `json:"pendingQuestion"`
					StreamingDraft  *struct {
						RunID        string `json:"runId"`
						RetryAttempt int    `json:"retryAttempt"`
					} `json:"streamingDraft"`
				}
				if err := json.Unmarshal(frame.Data, &snap); err != nil {
					fmt.Printf("\n[读取会话失败] %v\n", err)
					continue
				}
				if snap.Session.ID != sessionID {
					continue
				}
				activeRunID = snap.ActiveRunID
				if draft := snap.StreamingDraft; draft != nil && draft.RunID == activeRunID && draft.RetryAttempt > 0 {
					printedHeader = false
					printedThink = false
					fmt.Printf("\n[正在进行第 %d 次重试]\n", draft.RetryAttempt)
				}
				approval = snap.PendingApproval
				question = snap.PendingQuestion
				if question != nil && question.RunID != activeRunID {
					question = nil
				}
				if approval != nil {
					approval.printRequest()
				}
				if question != nil || approval != nil {
					printPrompt()
				}
			case "agent_event":
				var ev struct {
					Type     string `json:"type"`
					Progress *struct {
						OperationID  string `json:"operationId"`
						Phase        string `json:"phase"`
						ElapsedMS    int64  `json:"elapsedMs"`
						SummaryChars int    `json:"summaryChars"`
					} `json:"progress"`
					PendingQuestion *pendingQuestion `json:"pendingQuestion"`
					QuestionID      string           `json:"questionId"`
					SessionID       string           `json:"sessionId"`
					pendingApproval
					TurnIndex int `json:"turnIndex"`
					Attempt   int `json:"attempt"`
					DelayMs   int `json:"delayMs"`
					Event     struct {
						Type  string `json:"type"`
						Delta string `json:"delta"`
					} `json:"event"`
					Output *struct {
						IsError bool `json:"isError"`
					} `json:"output"`
					DurationMs int64  `json:"durationMs"`
					Status     string `json:"status"`
					Error      *struct {
						Code    string `json:"code"`
						Message string `json:"message"`
					} `json:"error"`
					Task *struct {
						ID    string `json:"id"`
						Title string `json:"title"`
					} `json:"task"`
					TaskID     string `json:"taskId"`
					Message    string `json:"message"`
					FromModeID string `json:"fromModeId"`
					ToModeID   string `json:"toModeId"`
					Result     *struct {
						Summary        string `json:"summary"`
						UntilMessageID string `json:"untilMessageId"`
						CompactedCount int    `json:"compactedCount"`
						KeptTailCount  int    `json:"keptTailCount"`
					} `json:"result"`
				}
				if err := json.Unmarshal(frame.Data, &ev); err != nil {
					continue
				}
				if ev.SessionID != "" && ev.SessionID != sessionID {
					continue
				}
				switch ev.Type {
				case "run_started":
					activeRunID = ev.RunID
					question = nil
					approval = nil
					printedHeader = false
					printedThink = false
				case "turn_started":
					if printedHeader || printedThink {
						fmt.Println()
					}
					printedHeader = false
					printedThink = false
					fmt.Printf("\n--- Turn %d ---", ev.TurnIndex+1)
				case "model_retry":
					if ev.RunID != activeRunID {
						continue
					}
					printedHeader = false
					printedThink = false
					fmt.Printf("\n[模型请求中断，%.1f 秒后进行第 %d 次重试]\n", float64(ev.DelayMs)/1000, ev.Attempt)
				case "model_stream":
					switch ev.Event.Type {
					case "thinking_delta":
						if !printedThink {
							fmt.Print("\n[Thinking] ")
							printedThink = true
						}
						fmt.Print(ev.Event.Delta)
					case "text_delta":
						if printedThink {
							fmt.Println()
							printedThink = false
						}
						if !printedHeader {
							fmt.Print("\nAssistant: ")
							printedHeader = true
						}
						fmt.Print(ev.Event.Delta)
					}
				case "tool_started":
					if printedHeader || printedThink {
						fmt.Println()
						printedHeader = false
						printedThink = false
					}
					if ev.ToolName != "question" {
						fmt.Printf("[调用工具] %s %s\n", ev.ToolName, string(ev.Input))
					}
				case "tool_finished":
					tag := "完成"
					if ev.Output != nil && ev.Output.IsError {
						tag = "失败"
					}
					fmt.Printf("[工具%s] %s (%dms)\n", tag, ev.ToolName, ev.DurationMs)
				case "question_requested":
					if ev.RunID != activeRunID || ev.PendingQuestion == nil || ev.PendingQuestion.RunID != ev.RunID {
						continue
					}
					question = ev.PendingQuestion
					printPrompt()
				case "question_resolved":
					if question != nil && question.RunID == ev.RunID && question.QuestionID == ev.QuestionID {
						question = nil
						fmt.Println("\n[提问已结束]")
					}
				case "tool_approval_requested":
					if ev.RunID != activeRunID {
						continue
					}
					if printedHeader || printedThink {
						fmt.Println()
						printedHeader = false
						printedThink = false
					}
					approval = &ev.pendingApproval
					approval.printRequest()
					printPrompt()
				case "tool_approval_resolved":
					if approval != nil && approval.RunID == ev.RunID && approval.ToolCallID == ev.ToolCallID {
						approval = nil
						printPrompt()
					}
				case "mode_switched":
					fmt.Printf("\n[切换模式] %s -> %s\n", ev.FromModeID, ev.ToModeID)
				case "task_spawned":
					if ev.Task != nil {
						fmt.Printf("\n[后台任务启动] %s (%s)\n", ev.Task.ID, ev.Task.Title)
					}
				case "task_progress":
					fmt.Printf("\n[任务进度 %s] %s\n", ev.TaskID, ev.Message)
				case "task_completed", "task_failed", "task_cancelled":
					if ev.Task != nil {
						fmt.Printf("\n[任务结束 %s] %s (%s)\n", ev.Task.ID, ev.Type, ev.Task.Title)
					}
				case "compaction_started":
					fmt.Println("\n[压缩开始] 正在整理上下文...")
				case "compaction_progress":
					if ev.Progress != nil {
						compactID = ev.Progress.OperationID
						fmt.Printf("\r[压缩 %s] %d 秒 / %d 字", ev.Progress.Phase, ev.Progress.ElapsedMS/1000, ev.Progress.SummaryChars)
					}
				case "compaction_finished":
					if ev.Result != nil {
						fmt.Printf("\n[压缩完成] 已折叠 %d 条消息，保留最近 %d 条 (节点 %s)\n--- 压缩摘要 ---\n%s\n----------------\n",
							ev.Result.CompactedCount, ev.Result.KeptTailCount, ev.Result.UntilMessageID, ev.Result.Summary)
					} else {
						fmt.Println("\n[压缩完成]")
					}
					printPrompt()
				case "compaction_failed":
					if ev.Error != nil {
						fmt.Printf("\n[压缩失败 %s] %s\n", ev.Error.Code, ev.Error.Message)
					} else {
						fmt.Println("\n[压缩失败]")
					}
					printPrompt()
				case "run_error":
					if ev.Error != nil {
						fmt.Printf("\n[运行错误 %s] %s\n", ev.Error.Code, ev.Error.Message)
					}
				case "run_finished":
					if activeRunID != ev.RunID {
						continue
					}
					if printedHeader || printedThink {
						fmt.Println()
						printedHeader = false
						printedThink = false
					}
					fmt.Printf("[运行结束: %s | session=%s]\n", ev.Status, sessionID)
					activeRunID = ""
					question = nil
					approval = nil
					printPrompt()
				}
			}

		case rawLine := <-lineCh:
			line := strings.TrimSpace(rawLine)
			if question != nil && (!strings.HasPrefix(line, "/") || line == "/skip" || strings.HasPrefix(line, "/text ")) {
				if line == "" {
					printPrompt()
					continue
				}
				if err := question.submit(ctx, sidecar, line); err != nil {
					fmt.Printf("[回答提交失败] %v\n", err)
					var sidecarErr *SidecarError
					if errors.As(err, &sidecarErr) && (sidecarErr.Code == "QUESTION_EXPIRED" || sidecarErr.Code == "QUESTION_NOT_FOUND") {
						question = nil
					}
				} else {
					question = nil
					fmt.Println("[已提交回答]")
				}
				printPrompt()
				continue
			}
			if approval != nil && !strings.HasPrefix(line, "/") {
				decision, feedback, ok := approval.parseDecision(line)
				if !ok {
					printPrompt()
					continue
				}
				if _, err := sidecar.ApproveTool(ctx, approval.RunID, approval.ToolCallID, decision, feedback, models.Get()); err != nil {
					fmt.Printf("[审批提交失败] %v\n", err)
				} else {
					fmt.Printf("[已提交审批] %s\n", decision)
					approval = nil
				}
				printPrompt()
				continue
			}

			if line == "" {
				printPrompt()
				continue
			}

			if strings.HasPrefix(line, "/") {
				fields := strings.Fields(line)
				cmd := fields[0]
				switch cmd {
				case "/quit", "/exit":
					return
				case "/help":
					printCLIHelp()
				case "/session", "/id":
					fmt.Printf("[当前会话] sessionId=%s (Web: %s/?session=%s)\n", sessionID, webURL, sessionID)
				case "/abort":
					if activeRunID == "" {
						fmt.Println("[提示] 当前没有进行中的运行。")
					} else if _, err := sidecar.AbortRun(ctx, activeRunID); err != nil {
						fmt.Printf("[中止失败] %v\n", err)
					} else {
						fmt.Println("[已请求中止]")
					}
				case "/steer":
					msg := strings.TrimSpace(strings.TrimPrefix(line, "/steer"))
					if msg == "" {
						fmt.Println("用法: /steer <补充或纠偏指令>")
					} else if _, err := sidecar.SteerRun(ctx, sessionID, msg); err != nil {
						fmt.Printf("[插话失败] %v\n", err)
					} else {
						fmt.Println("[插话已入队，将在下一轮生效]")
					}
				case "/compact":
					if compactCancel != nil {
						fmt.Println("[提示] 压缩请求仍在运行")
						break
					}
					compactCtx, cancel := context.WithCancel(ctx)
					compactCancel = cancel
					compactSession, compactModel := sessionID, models.Get()
					go func() {
						_, err := sidecar.Compact(compactCtx, compactSession, compactModel)
						select {
						case compactResults <- struct {
							sessionID string
							err       error
						}{compactSession, err}:
						case <-ctx.Done():
						}
					}()
				case "/cancel-compact":
					if compactCancel != nil {
						compactCancel()
						fmt.Println("[已请求取消压缩]")
					} else if compactID != "" {
						if _, err := sidecar.CancelCompaction(ctx, sessionID, compactID); err != nil {
							fmt.Printf("[取消压缩失败] %v\n", err)
						}
					} else {
						fmt.Println("[提示] 当前没有独立压缩请求")
					}
				case "/tasks":
					res, err := sidecar.ListTasks(ctx, sessionID)
					if err != nil {
						fmt.Printf("[查询任务失败] %v\n", err)
					} else {
						fmt.Printf("[后台任务]\n%s\n", prettyJSON(res))
					}
				case "/files":
					snap, err := tools.ListWorkspaceSnapshot(sessionID)
					if err != nil {
						fmt.Printf("[读取工作区失败] %v\n", err)
					} else {
						if snap["error"] != nil {
							fmt.Println(snap["error"])
							break
						}
						b, _ := json.MarshalIndent(snap["files"], "", "  ")
						fmt.Printf("[工作区文件 %v]\n%s\n", snap["workspaceDir"], string(b))
					}
				case "/sessions":
					res, err := sidecar.ListSessions(ctx)
					if err != nil {
						fmt.Printf("[查询会话失败] %v\n", err)
					} else {
						printSessionsSummary(res, sessionID, tools.snapshot())
					}
				case "/new":
					customID := ""
					title := ""
					rest := fields[1:]
					if len(rest) >= 2 && rest[0] == "--id" {
						customID = rest[1]
						title = strings.Join(rest[2:], " ")
					} else {
						title = strings.Join(rest, " ")
					}
					if title == "" {
						title = "Go CLI 会话"
					}
					created, err := sidecar.CreateSession(ctx, createSessionRequest{
						ID: customID, Title: title, WorkspaceID: nextWorkspace,
					})
					if err != nil {
						fmt.Printf("[创建会话失败] %v\n", err)
						break
					}
					sessionID = created.ID
					activeRunID = ""
					approval = nil
					startSSE(sessionID)
					fmt.Printf("[已切换到新会话] sessionId=%s\n", sessionID)
				case "/use":
					if len(fields) < 2 {
						fmt.Println("用法: /use <sessionId>")
					} else {
						targetID := fields[1]
						if _, err := sidecar.GetSession(ctx, targetID); err != nil {
							fmt.Printf("[切换会话失败] %v (可用 /new --id %s 创建)\n", err, targetID)
						} else {
							sessionID = targetID
							nextWorkspace = tools.snapshot().Bindings[sessionID]
							activeRunID = ""
							approval = nil
							startSSE(sessionID)
							fmt.Printf("[已切换会话] sessionId=%s\n", sessionID)
						}
					}
				case "/workspace", "/cd":
					target := strings.TrimSpace(strings.TrimPrefix(line, cmd))
					if target == "" {
						d := tools.snapshot()
						fmt.Printf("[当前会话] %s\n[新会话目录] %s\n", d.find(d.Bindings[sessionID]).Path, d.find(nextWorkspace).Path)
					} else if nextDir, err := tools.selectPath(target); err != nil {
						fmt.Printf("[切换工作区失败] %v\n", err)
					} else {
						nextWorkspace = nextDir.ID
						fmt.Printf("[新会话目录] %s\n", nextDir.Path)
					}
				case "/skills":
					handleSkills(ctx, sidecar, fields[1:])
				case "/skill_import":
					path := strings.TrimSpace(strings.TrimPrefix(line, cmd))
					if path == "" {
						line = "请从当前对话提炼适用条件、操作步骤和验收方法，排除路径和凭证，使用 skill_import 保存。"
						goto submit
					}
					if err := uploadSkills(ctx, sidecar, path); err != nil {
						fmt.Println(err)
					}
				case "/mode", "/code", "/plan", "/debug", "/ask":
					parts := fields
					if cmd == "/mode" {
						parts = fields[1:]
					}
					if len(parts) == 0 {
						fmt.Println("/mode ask|code|debug|plan")
						break
					}
					mode := strings.TrimPrefix(parts[0], "/")
					_, _, err := sidecar.doJSON(ctx, "POST", "/api/sessions/"+url.PathEscape(sessionID)+"/mode", map[string]string{"mode": mode})
					if err != nil {
						fmt.Println(err)
						break
					}
					fmt.Println("[模式]", mode)
					if len(parts) > 1 {
						line = strings.Join(parts[1:], " ")
						goto submit
					}
				case "/model":
					handleCLIModelCommand(fields[1:], models)
				default:
					_, raw, err := sidecar.doJSON(ctx, "GET", "/api/sessions/"+url.PathEscape(sessionID)+"/capabilities", nil)
					if err != nil {
						fmt.Println(err)
						break
					}
					var caps struct{ Skills []struct{ Name string } }
					if err = json.Unmarshal(raw, &caps); err != nil {
						fmt.Println(err)
						break
					}
					for _, skill := range caps.Skills {
						if "/"+skill.Name == cmd {
							goto submit
						}
					}
					fmt.Printf("未知命令: %s (输入 /help 查看帮助)\n", cmd)
				}
				printPrompt()
				continue
			}

		submit:
			if activeRunID != "" {
				fmt.Println("[运行中] 请使用 /steer <补充指令> 插话，或 /abort 中止当前运行。")
				continue
			}

			started, err := sidecar.StartRun(ctx, sessionID, line, models.Get())
			if err != nil {
				fmt.Printf("[启动运行失败] %v\n", err)
				printPrompt()
				continue
			}
			activeRunID = started.RunID
			printedHeader = false
			printedThink = false
			fmt.Printf("[已发送] session=%s | runId=%s (%s / %s)\n", sessionID, started.RunID, started.Protocol, started.Model)
		}
	}
}
