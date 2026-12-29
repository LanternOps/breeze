package installer

import (
	"fmt"
	"html"
	"regexp"
	"strings"
	"testing"
	"unicode"
)

// evalMsiCondition evaluates the subset of the Windows Installer conditional
// statement syntax this package uses, so the installer's conditions can be
// checked by meaning (which property values pass, which flows run an action)
// instead of by spelling. Supported: property names, "string literals",
// NOT / AND / OR (NOT binds tightest, then AND, then OR), parentheses, and
// the string comparison operators = <> >< << >> with the ~ prefix for a
// case-insensitive comparison. A bare property is true when it is set to a
// non-empty value; an unset property is the empty string. Anything else
// (integers, XOR/EQV/IMP, environment or component references) is reported
// as an error rather than guessed at.
func evalMsiCondition(cond string, props map[string]string) (bool, error) {
	toks, err := lexMsiCondition(cond)
	if err != nil {
		return false, err
	}
	p := &msiCondParser{toks: toks, props: props}
	v, err := p.parseOr()
	if err != nil {
		return false, err
	}
	if p.pos != len(p.toks) {
		return false, fmt.Errorf("unexpected %q at token %d", p.toks[p.pos].text, p.pos)
	}
	return v, nil
}

type msiTokKind int

const (
	msiTokIdent msiTokKind = iota
	msiTokString
	msiTokOp
	msiTokLParen
	msiTokRParen
)

type msiTok struct {
	kind msiTokKind
	text string
}

func lexMsiCondition(s string) ([]msiTok, error) {
	var out []msiTok
	for i := 0; i < len(s); {
		c := s[i]
		switch {
		case c == ' ' || c == '\t' || c == '\r' || c == '\n':
			i++
		case c == '(':
			out = append(out, msiTok{msiTokLParen, "("})
			i++
		case c == ')':
			out = append(out, msiTok{msiTokRParen, ")"})
			i++
		case c == '"':
			j := strings.IndexByte(s[i+1:], '"')
			if j < 0 {
				return nil, fmt.Errorf("unterminated string literal at %d", i)
			}
			out = append(out, msiTok{msiTokString, s[i+1 : i+1+j]})
			i += j + 2
		case strings.ContainsRune("~=<>", rune(c)):
			j := i
			if s[j] == '~' {
				j++
			}
			op := ""
			for _, cand := range []string{"<>", "><", "<<", ">>", "=", "<", ">"} {
				if strings.HasPrefix(s[j:], cand) {
					op = cand
					break
				}
			}
			if op == "" {
				return nil, fmt.Errorf("bad operator at %d", i)
			}
			out = append(out, msiTok{msiTokOp, s[i:j] + op})
			i = j + len(op)
		case c == '_' || unicode.IsLetter(rune(c)):
			j := i
			for j < len(s) && (s[j] == '_' || s[j] == '.' || unicode.IsLetter(rune(s[j])) || unicode.IsDigit(rune(s[j]))) {
				j++
			}
			out = append(out, msiTok{msiTokIdent, s[i:j]})
			i = j
		default:
			return nil, fmt.Errorf("unsupported character %q at %d", c, i)
		}
	}
	return out, nil
}

type msiCondParser struct {
	toks  []msiTok
	pos   int
	props map[string]string
}

func (p *msiCondParser) peekKeyword(kw string) bool {
	return p.pos < len(p.toks) && p.toks[p.pos].kind == msiTokIdent && strings.EqualFold(p.toks[p.pos].text, kw)
}

func (p *msiCondParser) parseOr() (bool, error) {
	v, err := p.parseAnd()
	if err != nil {
		return false, err
	}
	for p.peekKeyword("OR") {
		p.pos++
		r, err := p.parseAnd()
		if err != nil {
			return false, err
		}
		v = v || r
	}
	for _, kw := range []string{"XOR", "EQV", "IMP"} {
		if p.peekKeyword(kw) {
			return false, fmt.Errorf("%s is not supported by this evaluator", kw)
		}
	}
	return v, nil
}

func (p *msiCondParser) parseAnd() (bool, error) {
	v, err := p.parseNot()
	if err != nil {
		return false, err
	}
	for p.peekKeyword("AND") {
		p.pos++
		r, err := p.parseNot()
		if err != nil {
			return false, err
		}
		v = v && r
	}
	return v, nil
}

func (p *msiCondParser) parseNot() (bool, error) {
	if p.peekKeyword("NOT") {
		p.pos++
		v, err := p.parseNot()
		return !v, err
	}
	return p.parseTerm()
}

func (p *msiCondParser) value() (string, error) {
	if p.pos >= len(p.toks) {
		return "", fmt.Errorf("expected a value at end of condition")
	}
	t := p.toks[p.pos]
	p.pos++
	switch t.kind {
	case msiTokString:
		return t.text, nil
	case msiTokIdent:
		for _, kw := range []string{"NOT", "AND", "OR", "XOR", "EQV", "IMP"} {
			if strings.EqualFold(t.text, kw) {
				return "", fmt.Errorf("expected a value, got %s", t.text)
			}
		}
		return p.props[t.text], nil
	}
	return "", fmt.Errorf("expected a value, got %q", t.text)
}

func (p *msiCondParser) parseTerm() (bool, error) {
	if p.pos < len(p.toks) && p.toks[p.pos].kind == msiTokLParen {
		p.pos++
		v, err := p.parseOr()
		if err != nil {
			return false, err
		}
		if p.pos >= len(p.toks) || p.toks[p.pos].kind != msiTokRParen {
			return false, fmt.Errorf("missing )")
		}
		p.pos++
		return v, nil
	}
	left, err := p.value()
	if err != nil {
		return false, err
	}
	if p.pos >= len(p.toks) || p.toks[p.pos].kind != msiTokOp {
		return left != "", nil
	}
	op := p.toks[p.pos].text
	p.pos++
	right, err := p.value()
	if err != nil {
		return false, err
	}
	if strings.HasPrefix(op, "~") {
		op = op[1:]
		left, right = strings.ToLower(left), strings.ToLower(right)
	}
	switch op {
	case "=":
		return left == right, nil
	case "<>":
		return left != right, nil
	case "><":
		return strings.Contains(left, right), nil
	case "<<":
		return strings.HasPrefix(left, right), nil
	case ">>":
		return strings.HasSuffix(left, right), nil
	}
	return false, fmt.Errorf("operator %q is not supported by this evaluator", op)
}

// launchConditionsDecoded returns every <Launch> Condition with its XML
// escapes decoded, keyed in document order with its Message.
func launchConditionsDecoded(t *testing.T, wxs string) [][2]string {
	t.Helper()
	re := regexp.MustCompile(`<Launch\s+Condition="([^"]*)"\s+Message="([^"]*)"`)
	var out [][2]string
	for _, m := range re.FindAllStringSubmatch(wxs, -1) {
		out = append(out, [2]string{html.UnescapeString(m[1]), html.UnescapeString(m[2])})
	}
	if len(out) == 0 {
		t.Fatal("no <Launch> conditions found")
	}
	return out
}

// propertyTableValues returns the static Value of every <Property> element
// (decoded), the values Windows Installer starts a session with. A value
// that is a preprocessor variable ($(var.X), only defined when the build
// passes -d X=...) is skipped: a bare build defines none of them.
func propertyTableValues(wxs string) map[string]string {
	out := map[string]string{}
	re := regexp.MustCompile(`<Property\s+Id="([^"]+)"([^>]*)>`)
	valRe := regexp.MustCompile(`\sValue="([^"]*)"`)
	for _, m := range re.FindAllStringSubmatch(wxs, -1) {
		if vm := valRe.FindStringSubmatch(m[2]); vm != nil && !strings.Contains(vm[1], "$(var.") {
			if _, seen := out[m[1]]; !seen {
				out[m[1]] = html.UnescapeString(vm[1])
			}
		}
	}
	return out
}

func TestEvalMsiCondition(t *testing.T) {
	props := map[string]string{"A": "x", "URL": "HTTPS://Host", "Q": `"`}
	for _, c := range []struct {
		cond string
		want bool
	}{
		{`A`, true},
		{`B`, false},
		{`NOT B`, true},
		{`NOT A OR A`, true},
		{`NOT (A OR B)`, false},
		{`A AND NOT B`, true},
		{`B AND A OR A`, true},
		{`B AND (A OR A)`, false},
		{`URL ~<< "https://"`, true},
		{`URL << "https://"`, false},
		{`URL >< "/"`, true},
		{`URL >< Q`, false},
		{`Q >< Q`, true},
		{`A = "x"`, true},
		{`A <> "x"`, false},
		{`URL ~>> "host"`, true},
		{`REMOVE="ALL"`, false},
	} {
		got, err := evalMsiCondition(c.cond, props)
		if err != nil {
			t.Errorf("%s: %v", c.cond, err)
			continue
		}
		if got != c.want {
			t.Errorf("%s = %v, want %v", c.cond, got, c.want)
		}
	}
	for _, bad := range []string{`A XOR B`, `A = 1`, `(A`, `"open`, `A AND`} {
		if _, err := evalMsiCondition(bad, props); err == nil {
			t.Errorf("%s: want an error from the evaluator, got none", bad)
		}
	}
}
