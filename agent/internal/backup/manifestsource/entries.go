package manifestsource

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"strings"
)

// countEntries scans values one token at a time, including metadata arrays.
// No paths are materialized as a set: duplicates count independently.
func countEntries(r io.Reader, want int64) error {
	// A JSON escape needs up to six bytes per UTF-16 unit. Limit decoder
	// lookahead even for an unterminated hostile string.
	const window = 8 << 20
	input := &io.LimitedReader{R: r, N: window}
	d := json.NewDecoder(input)
	d.UseNumber()
	invalid := errors.New("invalid logical file list or entry count")
	if tok, err := d.Token(); err != nil {
		return err
	} else if tok != json.Delim('{') {
		return invalid
	}
	found := false
	for d.More() {
		input.N = window
		key, err := d.Token()
		if err != nil {
			return err
		}
		if !strings.EqualFold(key.(string), "files") {
			if err := skip(d, input, false); err != nil {
				return err
			}
			continue
		}
		if found {
			return invalid
		}
		found = true
		tok, err := d.Token()
		if err != nil {
			return err
		}
		if tok == nil {
			continue
		}
		if tok != json.Delim('[') {
			return invalid
		}
		for d.More() {
			if err := skip(d, input, true); err != nil {
				return err
			}
			want--
		}
		if _, err := d.Token(); err != nil {
			return err
		}
	}
	if tok, err := d.Token(); err != nil {
		return err
	} else if tok != json.Delim('}') || !found || want != 0 {
		return invalid
	}
	if _, err := d.Token(); err != nil && err != io.EOF {
		return err
	} else if err != io.EOF || input.N == 0 {
		return invalid
	}
	return nil
}

// Match the scanner's character and depth budgets. Charge the key,
// string and number framing tokens as well as their decoded text.
func skip(d *json.Decoder, input *io.LimitedReader, entry bool) error {
	budget := 1 << 20
	depth := 0
	for {
		input.N = 8 << 20
		tok, err := d.Token()
		if err != nil {
			return err
		}
		switch tok {
		case json.Delim('['), json.Delim('{'):
			depth++
		case json.Delim(']'), json.Delim('}'):
			depth--
		}
		if entry {
			budget -= 8
			switch v := tok.(type) {
			case string:
				budget -= 16
				for _, c := range v {
					budget--
					if c > 0xffff {
						budget--
					}
				}
			case json.Number:
				budget -= 16 + len(v)
			}
			if depth > 32 || budget < 0 {
				return errors.New("manifest entry exceeds scanner limits")
			}
		}
		if depth == 0 {
			return nil
		}
	}
}

// Decode retains json.Unmarshal semantics for readers that historically
// loaded a single object whole. For v4 only the typed entries accumulate.
func Decode[T any](s *ManifestSource, dest any, files *[]T) error {
	f, err := s.File()
	if err != nil {
		return err
	}
	if s.Format == "single" {
		data, err := os.ReadFile(f.Name())
		if err != nil {
			return err
		}
		return json.Unmarshal(data, dest)
	}
	d := json.NewDecoder(f)
	if _, err := d.Token(); err != nil {
		return err
	}
	for d.More() {
		token, err := d.Token()
		if err != nil {
			return err
		}
		key := token.(string)
		if !strings.EqualFold(key, "files") {
			var raw json.RawMessage
			if err := d.Decode(&raw); err != nil {
				return err
			}
			name, err := json.Marshal(key)
			if err != nil {
				return err
			}
			field := append([]byte{'{'}, name...)
			field = append(field, ':')
			field = append(field, raw...)
			if err := json.Unmarshal(append(field, '}'), dest); err != nil {
				return err
			}
			continue
		}
		start, err := d.Token()
		if err != nil {
			return err
		}
		if start == nil {
			*files = nil
			continue
		}
		*files = []T{}
		for d.More() {
			var entry T
			if err := d.Decode(&entry); err != nil {
				return err
			}
			*files = append(*files, entry)
		}
		if _, err := d.Token(); err != nil {
			return err
		}
	}
	_, err = d.Token()
	return err
}
