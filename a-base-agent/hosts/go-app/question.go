package main

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

type pendingQuestion struct {
	RunID      string `json:"runId"`
	QuestionID string `json:"questionId"`
	Question   string `json:"question"`
	Multiple   bool   `json:"multiple"`
	ExpiresAt  int64  `json:"expiresAt"`
	Options    []struct {
		Label       string `json:"label"`
		Description string `json:"description"`
	} `json:"options"`
}

func (q *pendingQuestion) printPrompt() {
	fmt.Printf("\n%s\n", q.Question)
	for i, option := range q.Options {
		fmt.Printf("  %d. %s %s\n", i+1, option.Label, option.Description)
	}
	fmt.Printf("%s 前未回答将自动继续。输入序号", time.UnixMilli(q.ExpiresAt).Format("15:04:05"))
	if q.Multiple {
		fmt.Print("（多选用逗号分隔）")
	}
	fmt.Print("，或输入自定义回答，/skip 跳过 > ")
}

func (q *pendingQuestion) submit(ctx context.Context, sidecar *SidecarClient, line string) error {
	answer := map[string]any{}
	switch {
	case line == "/skip":
		answer["skip"] = true
	case strings.HasPrefix(line, "/text "):
		answer["text"] = strings.TrimSpace(strings.TrimPrefix(line, "/text "))
	case strings.Trim(line, "0123456789,， ") == "":
		var selected []int
		for _, item := range strings.Split(strings.ReplaceAll(line, "，", ","), ",") {
			n, err := strconv.Atoi(strings.TrimSpace(item))
			if err != nil || n < 1 || n > len(q.Options) {
				return fmt.Errorf("请输入有效序号，填写数字内容请用 /text <回答>")
			}
			selected = append(selected, n-1)
		}
		answer["selected"] = selected
	default:
		answer["text"] = line
	}
	payload := map[string]any{"questionId": q.QuestionID, "answer": answer}
	_, _, err := sidecar.doJSON(ctx, http.MethodPost, "/api/runs/"+url.PathEscape(q.RunID)+"/answer", payload)
	return err
}
