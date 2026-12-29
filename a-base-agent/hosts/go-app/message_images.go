package main

import (
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
)

func (ws *WebServer) handleMessageImage(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
	if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" && site != "none" {
		writeError(w, http.StatusForbidden, errors.New("请从工作台打开图片"))
		return
	}
	sid, mid := r.PathValue("id"), r.PathValue("mid")
	index, err := strconv.Atoi(r.PathValue("index"))
	if err != nil || index < 1 || index > 999999 || mid == "." || mid == ".." || sid == "." || sid == ".." {
		writeError(w, http.StatusBadRequest, errors.New("图片位置无效"))
		return
	}
	if _, err := ws.tools.session(sid); err != nil {
		writeError(w, http.StatusForbidden, errors.New("请先关联此对话的工作区"))
		return
	}
	path := "/api/sessions/" + url.PathEscape(sid) + "/messages/" + url.PathEscape(mid) + "/images/" + strconv.Itoa(index)
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, ws.sidecar.BaseURL()+path, nil)
	if err != nil {
		writeSidecarError(w, err)
		return
	}
	client := *ws.sidecar.httpClient
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := client.Do(req)
	if err != nil {
		writeSidecarError(w, err)
		return
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		status := http.StatusBadGateway
		if res.StatusCode == http.StatusNotFound {
			status = http.StatusNotFound
		}
		writeError(w, status, errors.New("无法读取当前对话中的图片"))
		return
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, maxImageBytes+1))
	if err != nil {
		writeSidecarError(w, err)
		return
	}
	mime := res.Header.Get("Content-Type")
	if err := validatePicture(data, mime); err != nil {
		writeError(w, http.StatusUnprocessableEntity, err)
		return
	}
	w.Header().Set("Content-Type", mime)
	_, _ = w.Write(data)
}
