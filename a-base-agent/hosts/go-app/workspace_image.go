package main

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
)

func (b *HostToolsBackend) handleWorkspaceImage(w http.ResponseWriter, r *http.Request) {
	var req struct{ Path string }
	if !decodeJSON(w, r, &req) {
		return
	}
	root := r.PathValue("workspace")
	if !filepath.IsLocal(req.Path) || !samePath(root, r.URL.Query().Get("workspace")) {
		writeError(w, http.StatusBadRequest, errors.New("请使用已关联工作区内的图片相对路径"))
		return
	}
	path, err := resolveSafePath(root, req.Path)
	if err != nil {
		writeError(w, http.StatusForbidden, err)
		return
	}
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxImageBytes {
		writeError(w, http.StatusBadRequest, errors.New("请选择工作区内不超过 10 MiB 的图片文件"))
		return
	}
	file, err := os.Open(path)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	defer file.Close()
	opened, err := file.Stat()
	resolved, resolveErr := filepath.EvalSymlinks(path)
	if err != nil || resolveErr != nil || !os.SameFile(info, opened) || !pathWithin(root, resolved) {
		writeError(w, http.StatusConflict, errors.New("图片路径已改变，请重新选择"))
		return
	}
	data, err := io.ReadAll(io.LimitReader(file, maxImageBytes+1))
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	mime := http.DetectContentType(data)
	if err := validatePicture(data, mime); err != nil {
		writeError(w, http.StatusUnprocessableEntity, err)
		return
	}
	if r.Context().Err() != nil {
		return
	}
	var id [8]byte
	if _, err := rand.Read(id[:]); err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{
		"ref":      "asset-" + hex.EncodeToString(id[:]),
		"mimeType": mime,
		"data":     base64.StdEncoding.EncodeToString(data),
	})
}
