# How to export the docs to the published site

This page is for maintainers. `scripts/export-docs-site.cjs` turns the user-facing pages in `docs/` into the GSD Core pages of docs.opengsd.net. The site keeps its own `introduction` and `quickstart` pages; every other GSD Core page comes from here. [The daily job on the site](#the-daily-job-on-the-site) says how they get there.

## Check that the docs can be exported

The script reads and writes Markdown with development dependencies. Install them once in the checkout that holds the script:

```bash
npm ci --ignore-scripts
```

```bash
node scripts/export-docs-site.cjs --check
```

It converts every page and writes nothing. Each written page is parsed the way the site parses MDX, and refused if it holds anything that could run. It does not replace the site's own build. Exit 0 means the docs can be exported, exit 1 lists the violations, and exit 64 means the command was used wrongly. Add `--json` to get the violations as data. `npm run lint:ci` runs this check.

## Export into a site checkout

Export the docs of the latest release, not of `next`:

```bash
node scripts/export-docs-site.cjs --docs <gsd-core release checkout>/docs --out <site checkout>
```

`--out` must hold a `docs.json`. The export owns `core/navigation.json`, `core/redirects.json` and the pages under `core/` that carry the "Generated from" comment. It deletes a generated page whose source is gone, and it never touches a file without that comment. `--ref <name>` sets the branch or tag that links to unexported files point at; the default is `main`.

`--docs` must name the `docs` folder of a checkout. Any other folder, such as the checkout root, `docs/adr` or a translated folder like `docs/ko-KR`, is refused with `not_docs_root`, and a `docs` folder that holds no exportable page is refused with `no_pages`. Both exits are 1 and change nothing in the site.

If there is any violation, nothing is written.

## Read a violation

Each line names the file, the line number when there is one, and the kind:

| Kind | What it means | What to do |
|------|---------------|------------|
| `link_target_missing` | A relative link names a file that does not exist | Fix the path |
| `link_anchor_missing` | A link names a heading that does not exist, or one inside a quote, list, footnote or HTML element, which gets no anchor on the site | Point it at a heading that stands on its own, or drop the anchor |
| `fence_unclosed` | A code fence is never closed | Close it |
| `title_missing` | The page has no `# ` heading | Add one |
| `title_duplicate` | The page has two `# ` headings | Make the second a `## ` heading |
| `config_entry_stale` | The exclude or redirect list names a page that is gone (`--check` only) | Edit `scripts/export-docs-site.config.json` |
| `not_regular_file` | A symlink or other special file is where a page should be | Replace it with a real file |
| `route_collision` | Two pages would get the same address | Rename one |
| `target_not_generated` | The site has a hand-made file where a page would be written, or a symlinked folder on the way to it | Move or delete the file or link in the site repository |
| `not_docs_root` | `--docs` names a folder that is not called `docs`, such as the checkout root, `docs/adr` or a translated folder like `docs/ko-KR` | Pass the `docs` folder of the checkout |
| `no_pages` | `--docs` holds no page to export, so the run would delete every generated page of the site | Pass the `docs` folder of a checkout that has pages |
| `unsafe_url` | A link or `href`/`src` uses a scheme other than `http`, `https` or `mailto` | Use one of those, or a relative path |
| `unsafe_attribute` | An HTML tag carries an attribute that is not on the safe list, such as `style` or `onclick`, or an `id` or `name` that starts with `__` | Remove or rename the attribute |
| `unsafe_path` | A file or folder name of a page holds characters other than letters, digits, `.`, `_` and `-` | Rename it |
| `line_separator` | A line holds a U+2028 or U+2029 character, or a character reference outside code puts one, or a carriage return, into the written page, such as `&#x2028;` or `&#13;`. For a reference no line is given: search the page for `&#`, and its entry in `docs/README.md` | Delete the character or the reference |
| `text_too_long` | A page is longer than 400,000 characters; a line is longer than 20,000, or opens more than 10 quote and list markers; or a block is longer than 60,000 characters or holds more than 2,000 brackets, `*`, `_`, `~`, `<`, `!`, addresses or quote and list markers. A block is the text between two blank lines, so a list, a table or a long code block without blank lines counts as one. One line holds at most 2,000 repeated blanks. The same limits hold for a description in `docs/README.md` | Add blank lines, or split it |
| `unsafe_output` | The written page would not show as plain content: it would not parse, or it holds code, math or an element or attribute that is not allowed. The line is counted in the written page from its "Generated from" comment, so the site's own log gives a higher number. A heading whose text holds `{#` or `{/*` is refused this way too: the site takes them for the start of the heading's id or of a comment. So is a line outside a code block that only looks like a heading and ends in `{#x}`: the site rewrites it before it reads the page. Inside a code block, such a line is refused only when the text after its `#` marks starts with three backticks or tildes. Any opening or closing tag whose name starts with `MDX` in capitals is refused as well, even in code: the site rewrites a page that holds one in a second way. The line is then that of the first such tag in the docs page. If no line is given, search the page for `MDX`, also after `&lt;`, and look at its entry in `docs/README.md` | Simplify the Markdown at that place; report it, because an ordinary page never causes this |

## Leave a page out

A new page is exported without registration. To keep a contributor-only page off the site, add it to `exclude` in `scripts/export-docs-site.config.json`, with its path under `docs/` and a one-line reason. Links to it then go to GitHub.

## Rename or remove a page

A renamed page gets a new address, and the old one stops working. To keep the old one, add it to `redirects` in `scripts/export-docs-site.config.json`, with the page it leads to:

```json
"/core/how-to/old-name": "how-to/new-name.md"
```

The key is the old address on the site, without `.md`. The value is the path under `docs/`. Nothing reports a missing redirect, so add it in the pull request that renames the page. For a removed page, name the page that replaces it.

## Allow broken links

```bash
node scripts/export-docs-site.cjs --docs <dir> --out <site> --allow-broken-links
```

This reports missing targets and anchors without failing: a dead link becomes plain text, and a dead anchor is dropped from the link. Use it only to export a release that predates this check. When the released docs pass, stop using it.

## The daily job on the site

Once [open-gsd/docs#8](https://github.com/open-gsd/docs/pull/8) is merged, the workflow `Sync GSD Core docs` in `open-gsd/docs` runs this export once a day. It takes `docs/` from `main`, which is the latest release, so a change on `next` reaches the site with the next release. A maintainer of that repository can also start it by hand from its Actions tab.

Before it publishes, the job checks the pages a second time with a checker of its own. If that refuses a page, the job fails, nothing is published, and every page of the site stays as it is. The log of the job names the page and the line.

To fix it, change the page in `docs/` here. The fix has to be released before the job can pass. Then report the page: `--check` should have refused it first, so the export needs the same rule.
