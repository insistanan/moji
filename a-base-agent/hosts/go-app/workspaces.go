package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"sync"
)

type Workspace struct {
	ID     string `json:"id"`
	Path   string `json:"path"`
	Name   string `json:"name"`
	Hidden bool   `json:"hidden,omitempty"`
}

type directory struct {
	Workspaces []Workspace       `json:"workspaces"`
	Selected   string            `json:"selected"`
	Bindings   map[string]string `json:"bindings"`
}

type workspaceStore struct {
	mu      sync.Mutex
	path    string
	current directory
}

func (s *workspaceStore) snapshot() directory {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.current
}

func (d directory) find(id string) Workspace {
	for _, w := range d.Workspaces {
		if w.ID == id {
			return w
		}
	}
	return Workspace{}
}

func (w Workspace) check() error {
	if w.Path == "" {
		return errors.New("请先关联工作区")
	}
	actual, err := filepath.EvalSymlinks(w.Path)
	if err != nil {
		return fmt.Errorf("工作区不可用，请恢复原目录：%w", err)
	}
	info, err := os.Stat(actual)
	if err != nil {
		return err
	}
	if !info.IsDir() || !samePath(actual, w.Path) {
		return fmt.Errorf("工作区路径已改变，请恢复 %s", w.Path)
	}
	return nil
}

func (s *workspaceStore) update(fn func(*directory) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d := s.current
	d.Workspaces = slices.Clone(d.Workspaces)
	d.Bindings = maps.Clone(d.Bindings)
	if err := fn(&d); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(d, "", "  ")
	if err != nil {
		return err
	}
	if err := replaceFile(s.path, raw, 0600); err != nil {
		return err
	}
	s.current = d
	return nil
}

func replaceFile(path string, data []byte, mode os.FileMode) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".seed-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(data)
	if err == nil {
		err = f.Chmod(mode)
	}
	if err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

func openWorkspaces(path, initial string, explicit bool) (*workspaceStore, error) {
	s := &workspaceStore{path: path, current: directory{Bindings: map[string]string{}}}
	raw, err := os.ReadFile(path)
	if err == nil {
		if err = json.Unmarshal(raw, &s.current); err != nil {
			return nil, err
		}
		if !explicit {
			return s, nil
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, err
	}
	if err = os.MkdirAll(expandUserPath(initial), 0755); err != nil {
		return nil, err
	}
	_, err = s.selectPath(initial)
	return s, err
}

func (s *workspaceStore) selectPath(path string) (Workspace, error) {
	if expandUserPath(path) == "" {
		return Workspace{}, errors.New("请选择目录")
	}
	abs, err := filepath.Abs(expandUserPath(path))
	if err != nil {
		return Workspace{}, err
	}
	dir, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return Workspace{}, err
	}
	w := Workspace{Path: dir, Name: filepath.Base(dir)}
	if err = w.check(); err != nil {
		return Workspace{}, err
	}
	err = s.update(func(d *directory) error {
		for i, existing := range d.Workspaces {
			if samePath(existing.Path, dir) {
				w.ID = existing.ID
				d.Workspaces[i] = w
				d.Selected = w.ID
				return nil
			}
		}
		var id [12]byte
		if _, err := rand.Read(id[:]); err != nil {
			return err
		}
		w.ID = hex.EncodeToString(id[:])
		d.Workspaces = append(d.Workspaces, w)
		d.Selected = w.ID
		return nil
	})
	return w, err
}

func (s *workspaceStore) bind(id string, sessions ...string) error {
	return s.update(func(d *directory) error {
		w := d.find(id)
		if w.Hidden {
			return errors.New("请先重新添加工作区")
		}
		if err := w.check(); err != nil {
			return err
		}
		for _, sid := range sessions {
			if prior := d.Bindings[sid]; prior != "" && prior != id {
				return errors.New("已有会话不能更换工作区")
			}
			d.Bindings[sid] = id
		}
		d.Selected = id
		return nil
	})
}
func (s *workspaceStore) session(sid string) (Workspace, error) {
	d := s.snapshot()
	w := d.find(d.Bindings[sid])
	return w, w.check()
}

func (s *workspaceStore) inheritBinding(parentSessionID, childSessionID string) error {
	return s.update(func(d *directory) error {
		workspaceID := d.Bindings[parentSessionID]
		w := d.find(workspaceID)
		if err := w.check(); err != nil {
			return err
		}
		d.Bindings[childSessionID] = workspaceID
		return nil
	})
}

func (s *workspaceStore) hide(id string) error {
	return s.update(func(d *directory) error {
		if d.find(id).ID == "" {
			return errors.New("找不到工作区")
		}
		if d.Selected == id {
			d.Selected = ""
		}
		for i, w := range d.Workspaces {
			if w.ID == id {
				d.Workspaces[i].Hidden = true
			} else if !w.Hidden && d.Selected == "" {
				d.Selected = w.ID
			}
		}
		return nil
	})
}
