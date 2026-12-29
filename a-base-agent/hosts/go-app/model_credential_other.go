//go:build !windows

package main

// 其他平台通过用户配置目录和 0600 文件权限限制访问。
func sealModelCredential(data []byte) ([]byte, error) { return data, nil }
func openModelCredential(data []byte) ([]byte, error) { return data, nil }
