package manifestsource

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"unicode/utf8"
)

const (
	SingleBytes int64 = 2 << 30
	rootBytes         = 1 << 20
	maxParts          = 512
	partBytes         = 32 << 20
	storedBytes       = 33 << 20
	totalBytes        = 16 << 30
)

// Limits can only lower the production bounds. Shared test vectors use a
// smaller cut size to exercise multi-part reads without huge fixtures.
type Limits struct {
	SingleBytes       int64 `json:"singleBytes"`
	RootBytes         int64 `json:"rootBytes"`
	PartCount         int64 `json:"partCount"`
	PartDecodedBytes  int64 `json:"partDecodedBytes"`
	TotalDecodedBytes int64 `json:"totalDecodedBytes"`
}

func bound(n, ceiling int64) int64 {
	if n > 0 && n < ceiling {
		return n
	}
	return ceiling
}

type part struct {
	Ordinal      int64
	Bytes        int64
	DecodedBytes int64
	SHA256       string
}

type document struct {
	Entries       int64
	DecodedBytes  int64
	DecodedSHA256 string
	Parts         []part
}

// encoding/json's struct matching accepts case aliases, duplicate fields,
// missing zero-valued fields and null integers. Require exact members instead.
func exact(data []byte, fields map[string]any) bool {
	d := json.NewDecoder(bytes.NewReader(data))
	if t, e := d.Token(); e != nil || t != json.Delim('{') {
		return false
	}
	for d.More() {
		k, e := d.Token()
		if e != nil {
			return false
		}
		key, ok := k.(string)
		if !ok {
			return false
		}
		dst, ok := fields[key]
		if !ok {
			return false
		}
		delete(fields, key)
		var raw json.RawMessage
		if d.Decode(&raw) != nil || string(raw) == "null" || json.Unmarshal(raw, dst) != nil {
			return false
		}
	}
	t, e := d.Token()
	return e == nil && t == json.Delim('}') && len(fields) == 0
}

func validHash(s string) bool {
	if len(s) != 64 || strings.ToLower(s) != s {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

func parseRoot(data []byte, id string, l Limits) (*document, error) {
	var top map[string]json.RawMessage
	var version float64
	if json.Unmarshal(data, &top) != nil || json.Unmarshal(top["formatVersion"], &version) != nil || version != 4 {
		return nil, nil
	}
	invalid := failure("root_invalid", errors.New("invalid root schema or part layout"), true)
	var name, enc string
	var ver int
	var files json.RawMessage
	var parts []json.RawMessage
	d := new(document)
	if !utf8.Valid(data) || !exact(data, map[string]any{
		"id": &name, "formatVersion": &ver, "files": &files,
	}) || name != id || ver != 4 || name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\\\x00") {
		return nil, invalid
	}
	if !exact(files, map[string]any{
		"encoding": &enc, "entries": &d.Entries, "decodedBytes": &d.DecodedBytes,
		"decodedSha256": &d.DecodedSHA256, "parts": &parts,
	}) || enc != "gzip-snapshot-json-v1" || d.Entries < 0 || !validHash(d.DecodedSHA256) {
		return nil, invalid
	}
	if d.DecodedBytes < 1 || d.DecodedBytes > totalBytes || len(parts) < 1 || len(parts) > maxParts {
		return nil, invalid
	}
	cut := bound(l.PartDecodedBytes, partBytes)
	var sum int64
	for i, raw := range parts {
		var p part
		if !exact(raw, map[string]any{
			"ordinal": &p.Ordinal, "bytes": &p.Bytes, "decodedBytes": &p.DecodedBytes, "sha256": &p.SHA256,
		}) || p.Ordinal != int64(i) || !validHash(p.SHA256) {
			return nil, invalid
		}
		if p.Bytes < 1 || p.Bytes > storedBytes || p.DecodedBytes < 1 || p.DecodedBytes > cut ||
			i < len(parts)-1 && p.DecodedBytes != cut {
			return nil, invalid
		}
		sum += p.DecodedBytes
		d.Parts = append(d.Parts, p)
	}
	if sum != d.DecodedBytes {
		return nil, invalid
	}
	if sum > bound(l.TotalDecodedBytes, totalBytes) || int64(len(parts)) > bound(l.PartCount, maxParts) {
		return nil, failure("over_limit", errors.New("declared totals exceed reader limits"), true)
	}
	return d, nil
}
