package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

type sidecarProcess struct {
	url  string
	cmd  *exec.Cmd
	in   io.WriteCloser
	done chan error
}

func startSidecar(ctx context.Context, webURL, token string) (*sidecarProcess, error) {
	cmd := exec.Command("node", "--import", "tsx", "hosts/go-app/sidecar/main.ts")
	cmd.Dir = "../.."
	cmd.Stderr = os.Stderr
	cmd.Env = append(cmd.Environ(), "GO_HOST_MANAGED=1", "HOST_CALLBACK_URL="+webURL,
		"HOST_CALLBACK_TOKEN="+token, "AGENT_SIDECAR_HOST=127.0.0.1", "AGENT_SIDECAR_PORT=0")
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		in.Close()
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("启动底座失败，请检查 Node.js 24 环境：%w", err)
	}
	child := &sidecarProcess{cmd: cmd, in: in, done: make(chan error, 1)}
	ready := make(chan string, 1)
	go func() {
		readErr := forwardSidecarOutput(out, ready)
		child.done <- errors.Join(readErr, cmd.Wait())
		close(child.done)
	}()
	select {
	case raw := <-ready:
		port, err := strconv.ParseUint(raw, 10, 16)
		if err != nil || port == 0 {
			child.stop()
			return nil, fmt.Errorf("底座返回的端口无效：%q", raw)
		}
		child.url = "http://127.0.0.1:" + raw
		return child, nil
	case err := <-child.done:
		return nil, errors.Join(errors.New("底座在就绪前退出，请检查启动日志和根目录 npm 依赖"), err)
	case <-time.After(30 * time.Second):
		child.stop()
		return nil, fmt.Errorf("底座启动超时（30 秒）")
	case <-ctx.Done():
		child.stop()
		return nil, ctx.Err()
	}
}

// 只从本次启动的子进程接收一次就绪通知，其他输出照常显示。
func forwardSidecarOutput(out io.Reader, ready chan<- string) error {
	lines := bufio.NewReader(out)
	for {
		line, err := lines.ReadString('\n')
		if raw, ok := strings.CutPrefix(line, "GO_SIDECAR_READY "); ok {
			ready <- strings.TrimSpace(raw)
			_, err = io.Copy(os.Stdout, lines)
			return err
		}
		fmt.Print(line)
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
}

func (child *sidecarProcess) stop() {
	child.in.Close()
	select {
	case err := <-child.done:
		if err != nil {
			fmt.Fprintln(os.Stderr, "底座关闭异常：", err)
		}
	case <-time.After(5 * time.Second):
		fmt.Fprintln(os.Stderr, "底座关闭超时，强制结束进程")
		if err := child.cmd.Process.Kill(); err != nil {
			fmt.Fprintln(os.Stderr, err)
		}
		<-child.done
	}
}
