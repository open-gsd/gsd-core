---
type: Fixed
pr: 7084
---
**The secret-read guard no longer denies scripts and operands that read no file** — a `bash <<'EOF'` script with thirty lines of `${x:-default}` expansions was denied `command-too-complex` because each default was scanned as its own copy of the whole script, and text holding a plain `${HOME}` past 262,144 characters was denied `secret-read` naming the text as the file read. Defaults of plain words on different lines are now read together (a default holding a quote, backslash, `---
type: Fixed
pr: 7084
---
**The secret-read guard no longer denies scripts and operands that read no file** — a `bash <<'EOF'` script with thirty lines of `${x:-default}` expansions was denied `command-too-complex` because each default was scanned as its own copy of the whole script, and text holding a plain `${HOME}` past 262,144 characters was denied `secret-read` naming the text as the file read. Defaults of plain words on different lines are now read together (a default holding a quote, backslash, `$`, backtick, bracket, brace, parenthesis, `;`, `&`, `|`, `#`, redirection or newline is still read on its own), the length bound applies only to text that holds a default operator, and a bound that is hit is reported as `command-too-complex` (#6748).
