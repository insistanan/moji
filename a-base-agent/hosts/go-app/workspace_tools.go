package main

import (
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
)

type WorkspaceFileEntry struct {
	Name  string `json:"name"`
	Path  string `json:"path"`
	IsDir bool   `json:"isDir"`
	Size  int64  `json:"size"`
}

type DirEntryItem struct {
	Name string `json:"name"`
	Path string `json:"path"`
}

func (b *HostToolsBackend) RecentWorkspaces() []string {
	var paths []string
	for _, w := range b.snapshot().Workspaces {
		if !w.Hidden {
			paths = append(paths, w.Path)
		}
	}
	return paths
}

func expandUserPath(raw string) string {
	cleaned := strings.TrimSpace(raw)
	if cleaned == "~" || strings.HasPrefix(cleaned, "~/") || strings.HasPrefix(cleaned, "~\\") {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			if cleaned == "~" {
				return home
			}
			return filepath.Join(home, cleaned[2:])
		}
	}
	return cleaned
}

func (b *HostToolsBackend) BrowseDirectories(dir string) (map[string]any, error) {
	target := expandUserPath(dir)
	if target == "" {
		d := b.snapshot()
		target = d.find(d.Selected).Path
	}
	absDir, err := filepath.Abs(target)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(absDir)
	if err != nil {
		return nil, err
	}
	dirs := make([]DirEntryItem, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		dirs = append(dirs, DirEntryItem{
			Name: entry.Name(),
			Path: filepath.Join(absDir, entry.Name()),
		})
	}
	sort.Slice(dirs, func(i, j int) bool {
		di := strings.HasPrefix(dirs[i].Name, ".")
		dj := strings.HasPrefix(dirs[j].Name, ".")
		if di != dj {
			return !di
		}
		return strings.ToLower(dirs[i].Name) < strings.ToLower(dirs[j].Name)
	})

	parent := filepath.Dir(absDir)
	if parent == absDir {
		parent = ""
	}

	var roots []string
	seenRoots := map[string]bool{}
	addRoot := func(p string) {
		if p == "" || seenRoots[p] {
			return
		}
		if info, statErr := os.Stat(p); statErr == nil && info.IsDir() {
			seenRoots[p] = true
			roots = append(roots, p)
		}
	}
	addRoot(b.initialWorkspace)
	if home, hErr := os.UserHomeDir(); hErr == nil {
		addRoot(home)
	}
	if runtime.GOOS == "windows" {
		for drive := 'C'; drive <= 'Z'; drive++ {
			addRoot(fmt.Sprintf("%c:\\", drive))
		}
	} else {
		addRoot("/")
	}

	return map[string]any{
		"currentPath":      absDir,
		"parentPath":       parent,
		"dirs":             dirs,
		"roots":            roots,
		"recentWorkspaces": b.RecentWorkspaces(),
	}, nil
}

func pathWithin(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func samePath(a, b string) bool {
	if runtime.GOOS == "windows" {
		return strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
	}
	return filepath.Clean(a) == filepath.Clean(b)
}

func resolveSafePath(wsDir, rel string) (string, error) {
	cleaned := strings.TrimSpace(rel)
	if cleaned == "" {
		cleaned = "."
	}
	if filepath.IsAbs(cleaned) {
		return "", fmt.Errorf("absolute paths are not allowed; use a path relative to workspace")
	}
	root, err := filepath.Abs(wsDir)
	if err != nil {
		return "", err
	}
	if resolved, evalErr := filepath.EvalSymlinks(root); evalErr == nil {
		root = resolved
	}
	absTarget, err := filepath.Abs(filepath.Join(root, cleaned))
	if err != nil {
		return "", err
	}
	if !pathWithin(root, absTarget) {
		return "", fmt.Errorf("path escapes workspace boundary: %s", rel)
	}
	// Existing symlinks (including directory links) must still resolve inside the workspace.
	if resolved, evalErr := filepath.EvalSymlinks(absTarget); evalErr == nil {
		if !pathWithin(root, resolved) {
			return "", fmt.Errorf("path escapes workspace boundary: %s", rel)
		}
		return resolved, nil
	}
	// For a new path, validate the nearest existing parent to prevent symlink directory escapes.
	parent := filepath.Dir(absTarget)
	for {
		resolved, evalErr := filepath.EvalSymlinks(parent)
		if evalErr == nil {
			if !pathWithin(root, resolved) {
				return "", fmt.Errorf("path escapes workspace boundary: %s", rel)
			}
			break
		}
		next := filepath.Dir(parent)
		if next == parent {
			break
		}
		parent = next
	}
	return absTarget, nil
}

func (b *HostToolsBackend) ListWorkspaceSnapshot(sid string) (map[string]any, error) {
	d := b.snapshot()
	id := d.Selected
	if sid != "" {
		id = d.Bindings[sid]
	}
	w := d.find(id)
	if err := w.check(); err != nil {
		return map[string]any{"workspaceDir": w.Path, "error": err.Error()}, nil
	}
	wsDir := w.Path
	const maxFiles = 250
	files := []WorkspaceFileEntry{}
	filesTruncated := false
	errSkipCap := errors.New("max workspace files cap")

	err := filepath.WalkDir(wsDir, func(path string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if path == wsDir {
			return nil
		}
		name := d.Name()
		if strings.HasPrefix(name, ".") || (d.IsDir() && (name == "node_modules" || name == "dist" || name == "target" || name == "__pycache__")) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if len(files) >= maxFiles {
			filesTruncated = true
			return errSkipCap
		}
		rel, _ := filepath.Rel(wsDir, path)
		info, infoErr := d.Info()
		var size int64
		if infoErr == nil {
			size = info.Size()
		}
		files = append(files, WorkspaceFileEntry{
			Name:  name,
			Path:  filepath.ToSlash(rel),
			IsDir: d.IsDir(),
			Size:  size,
		})
		return nil
	})
	if err != nil && !errors.Is(err, errSkipCap) {
		return nil, err
	}

	defaultShell, availableShells := detectHostShells()
	return map[string]any{
		"workspaceDir":     wsDir,
		"recentWorkspaces": b.RecentWorkspaces(),
		"os":               runtime.GOOS,
		"defaultShell":     defaultShell,
		"availableShells":  availableShells,
		"files":            files,
		"filesTruncated":   filesTruncated,
		"workspaceId":      w.ID,
	}, nil
}

func (b *HostToolsBackend) handleReadFile(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Path       string `json:"path"`
		OffsetLine int    `json:"offsetLine"`
		LimitLines int    `json:"limitLines"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	target, err := resolveSafePath(r.PathValue("workspace"), req.Path)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	raw, err := os.ReadFile(target)
	if err != nil {
		writeError(w, http.StatusNotFound, err)
		return
	}
	allLines := strings.Split(string(raw), "\n")
	totalLines := len(allLines)

	startIdx := 0
	if req.OffsetLine > 1 {
		startIdx = req.OffsetLine - 1
	}
	if startIdx > totalLines {
		startIdx = totalLines
	}
	limit := 400
	if req.LimitLines > 0 {
		limit = min(req.LimitLines, 1000)
	}
	endIdx := startIdx + limit
	if endIdx > totalLines {
		endIdx = totalLines
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"path":       req.Path,
		"startLine":  startIdx + 1,
		"endLine":    endIdx,
		"totalLines": totalLines,
		"truncated":  endIdx < totalLines,
		"content":    strings.Join(allLines[startIdx:endIdx], "\n"),
	})
}
