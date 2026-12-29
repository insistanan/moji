package main

import (
	"runtime"
	"syscall"
	"unsafe"
)

type modelDataBlob struct {
	size uint32
	data *byte
}

var (
	modelCrypt32       = syscall.NewLazyDLL("crypt32.dll")
	modelProtectData   = modelCrypt32.NewProc("CryptProtectData")
	modelUnprotectData = modelCrypt32.NewProc("CryptUnprotectData")
)

func sealModelCredential(data []byte) ([]byte, error) {
	return transformModelCredential(modelProtectData, data)
}

func openModelCredential(data []byte) ([]byte, error) {
	return transformModelCredential(modelUnprotectData, data)
}

// DPAPI 默认按当前 Windows 用户保护密钥，并禁止弹出系统对话框。
func transformModelCredential(proc *syscall.LazyProc, data []byte) ([]byte, error) {
	input := modelDataBlob{size: uint32(len(data)), data: unsafe.SliceData(data)}
	var output modelDataBlob
	const cryptProtectUIForbidden = 1
	ok, _, err := proc.Call(uintptr(unsafe.Pointer(&input)), 0, 0, 0, 0, cryptProtectUIForbidden, uintptr(unsafe.Pointer(&output)))
	runtime.KeepAlive(input)
	if ok == 0 {
		return nil, err
	}
	defer syscall.LocalFree(syscall.Handle(uintptr(unsafe.Pointer(output.data))))
	return append([]byte(nil), unsafe.Slice(output.data, output.size)...), nil
}
