package main

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/gif"
	_ "image/jpeg"
	_ "image/png"
	"net/http"

	_ "golang.org/x/image/webp"
)

const (
	maxImageBytes   = 10 << 20
	maxUploadImages = 10
	maxImagePixels  = 24_000_000
)

var errImageFormat = errors.New("图片格式无效或文件受损，请使用 PNG、JPEG、WebP 或 GIF")

type uploadedImage struct {
	MimeType string `json:"mimeType"`
	Data     string `json:"data"`
}

func parseUploads(raw json.RawMessage) ([]uploadedImage, error) {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if token, err := decoder.Token(); err != nil || token != json.Delim('[') {
		return nil, errors.New("请直接上传图片文件")
	}
	images := make([]uploadedImage, 0, maxUploadImages)
	total := 0
	for decoder.More() {
		i := len(images)
		if i == maxUploadImages {
			return nil, fmt.Errorf("一次最多上传 %d 张图片", maxUploadImages)
		}
		var img uploadedImage
		if err := decoder.Decode(&img); err != nil {
			return nil, fmt.Errorf("第 %d 张图片：请直接上传图片文件", i+1)
		}
		if len(img.Data) > base64.StdEncoding.EncodedLen(maxImageBytes) {
			return nil, fmt.Errorf("第 %d 张图片超过 10 MiB", i+1)
		}
		data, err := base64.StdEncoding.Strict().DecodeString(img.Data)
		if err != nil || len(data) == 0 || len(data) > maxImageBytes || len(img.Data) != base64.StdEncoding.EncodedLen(len(data)) {
			return nil, fmt.Errorf("第 %d 张图片数据无效", i+1)
		}
		total += len(data)
		if total > 32<<20 {
			return nil, fmt.Errorf("添加第 %d 张图片后超过 32 MiB，请减少附件", i+1)
		}
		if err := validatePicture(data, img.MimeType); err != nil {
			return nil, fmt.Errorf("第 %d 张图片：%w", i+1, err)
		}
		images = append(images, img)
	}
	if token, err := decoder.Token(); err != nil || token != json.Delim(']') {
		return nil, errors.New("图片列表不完整，请重新上传")
	}
	return images, nil
}

// Limit concurrent full decodes even when a long conversation loads many thumbnails.
var imageDecoders = make(chan struct{}, 2)

func validatePicture(data []byte, mime string) error {
	if len(data) == 0 || len(data) > maxImageBytes || http.DetectContentType(data) != mime {
		return errImageFormat
	}
	imageDecoders <- struct{}{}
	defer func() { <-imageDecoders }()
	cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || "image/"+format != mime || cfg.Width < 1 || cfg.Height < 1 {
		return errImageFormat
	}
	if cfg.Width > maxImagePixels/cfg.Height || cfg.Width > 16384 || cfg.Height > 16384 {
		return errors.New("图片不能超过 2400 万像素，单边最多 16384 像素")
	}
	switch format {
	case "gif":
		if err := checkGIFFrames(data, cfg.Width*cfg.Height); err != nil {
			return err
		}
		if _, err := gif.DecodeAll(bytes.NewReader(data)); err != nil {
			return errImageFormat
		}
		return nil
	case "webp":
		if err := checkWebPFrame(data, cfg); err != nil {
			return err
		}
	case "png":
		for pos := 8; pos+12 <= len(data); {
			tag := string(data[pos+4 : pos+8])
			if tag == "acTL" {
				return errors.New("请将动画 PNG 转为 GIF 或静态图片")
			}
			if tag == "IDAT" {
				break
			}
			n := binary.BigEndian.Uint32(data[pos:])
			if n > uint32(len(data)-pos-12) {
				return errImageFormat
			}
			pos += 12 + int(n)
		}
	case "jpeg":
	default:
		return errImageFormat
	}
	decoded, _, err := image.Decode(bytes.NewReader(data))
	if err != nil || decoded.Bounds().Size() != image.Pt(cfg.Width, cfg.Height) {
		return errImageFormat
	}
	return nil
}

// Check the actual VP8 frame against the optional extended canvas before allocating pixels.
func checkWebPFrame(data []byte, cfg image.Config) error {
	if len(data) < 20 || binary.LittleEndian.Uint32(data[4:]) != uint32(len(data)-8) {
		return errImageFormat
	}
	found := false
	for pos := 12; pos < len(data); {
		if len(data)-pos < 8 {
			return errImageFormat
		}
		n := binary.LittleEndian.Uint32(data[pos+4:])
		if n > uint32(len(data)-pos-8) {
			return errImageFormat
		}
		chunk := data[pos+8 : pos+8+int(n)]
		var width, height int
		switch string(data[pos : pos+4]) {
		case "ANIM", "ANMF":
			return errors.New("请将动画 WebP 转为 GIF 或静态图片")
		case "VP8X":
			if pos != 12 || n != 10 {
				return errImageFormat
			}
			if chunk[0]&2 != 0 {
				return errors.New("请将动画 WebP 转为 GIF 或静态图片")
			}
		case "VP8 ":
			if n < 10 {
				return errImageFormat
			}
			width = int(binary.LittleEndian.Uint16(chunk[6:]) & 0x3fff)
			height = int(binary.LittleEndian.Uint16(chunk[8:]) & 0x3fff)
		case "VP8L":
			if n < 5 {
				return errImageFormat
			}
			dims := binary.LittleEndian.Uint32(chunk[1:])
			width, height = 1+int(dims&0x3fff), 1+int((dims>>14)&0x3fff)
		}
		if width != 0 || height != 0 {
			if found || width != cfg.Width || height != cfg.Height {
				return errImageFormat
			}
			found = true
		}
		pos += 8 + int(n) + int(n%2)
	}
	if !found {
		return errImageFormat
	}
	return nil
}

// DecodeAll retains every frame. Count descriptors and bound total canvas work first.
func checkGIFFrames(data []byte, pixels int) error {
	palette := func(flags byte) int {
		if flags&0x80 == 0 {
			return 0
		}
		return 6 << (flags & 7)
	}
	if len(data) < 13 {
		return errImageFormat
	}
	frames := 0
	for pos := 13 + palette(data[10]); pos < len(data); {
		switch data[pos] {
		case 0x3b:
			return nil
		case 0x21:
			pos += 2
		case 0x2c:
			frames++
			if frames > 120 || frames > 48_000_000/pixels {
				return errors.New("GIF 帧数或总像素过多，请缩短动画或减小尺寸")
			}
			if pos+10 >= len(data) {
				return errImageFormat
			}
			pos += 11 + palette(data[pos+9])
		default:
			return errImageFormat
		}
		for pos < len(data) && data[pos] != 0 {
			pos += int(data[pos]) + 1
		}
		pos++
	}
	return errImageFormat
}
