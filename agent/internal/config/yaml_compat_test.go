package config

import (
	"reflect"
	"testing"

	"go.yaml.in/yaml/v3"
)

// The agent rewrites agent.yaml, secrets.yaml and the helper files with
// yaml.Marshal, and edits some of them through yaml.Node to keep comments.
// These pin the exact bytes so a YAML library change that alters what the
// agent writes on disk fails here first. The one difference from
// gopkg.in/yaml.v3 v3.0.1 is that a literal "<<" value is now quoted.

var yamlCompatValues = map[string]any{
	"agent_id":            "0123abcd",
	"server_url":          "https://rmm.example.test:8443/api",
	"enrollment_key":      "",
	"looks_bool":          "yes",
	"looks_number":        "0755",
	"looks_null":          "~",
	"merge_key_text":      "<<",
	"colon_text":          "key: value",
	"heartbeat_interval":  60,
	"debug":               false,
	"ratio":               0.5,
	"ca_pem":              "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
	"allowed_paths":       []any{"/var/log", "C:\\Program Files\\Breeze"},
	"nested":              map[string]any{"b": 2, "a": "1"},
	"unicode":             "caf\u00e9 \u2014 ok",
	"trailing_space_text": "value ",
}

const yamlCompatGolden = `agent_id: 0123abcd
allowed_paths:
    - /var/log
    - C:\Program Files\Breeze
ca_pem: |
    -----BEGIN CERTIFICATE-----
    MIIB
    -----END CERTIFICATE-----
colon_text: 'key: value'
debug: false
enrollment_key: ""
heartbeat_interval: 60
looks_bool: "yes"
looks_null: "~"
looks_number: "0755"
merge_key_text: "<<"
nested:
    a: "1"
    b: 2
ratio: 0.5
server_url: https://rmm.example.test:8443/api
trailing_space_text: 'value '
unicode: café — ok
`

func TestYAMLMarshalBytesAreStable(t *testing.T) {
	out, err := yaml.Marshal(yamlCompatValues)
	if err != nil {
		t.Fatal(err)
	}
	if string(out) != yamlCompatGolden {
		t.Fatalf("yaml.Marshal output changed:\n%s", out)
	}
	var back map[string]any
	if err := yaml.Unmarshal(out, &back); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(back, yamlCompatValues) {
		t.Fatalf("round trip changed values:\n got %#v\nwant %#v", back, yamlCompatValues)
	}
}

func TestYAMLNodeEditKeepsComments(t *testing.T) {
	const in = "# managed by Breeze\nagent_id: abc # keep\nserver_url: https://rmm.example.test\n"
	const want = "# managed by Breeze\nagent_id: def # keep\nserver_url: https://rmm.example.test\n"
	var doc yaml.Node
	if err := yaml.Unmarshal([]byte(in), &doc); err != nil {
		t.Fatal(err)
	}
	doc.Content[0].Content[1].Value = "def"
	out, err := yaml.Marshal(&doc)
	if err != nil {
		t.Fatal(err)
	}
	if string(out) != want {
		t.Fatalf("got:\n%s\nwant:\n%s", out, want)
	}
}
