# Custom phase IDs

The identity rules for phases created with `"phase_naming": "custom"`: how an ID becomes a directory, which IDs are refused, and how readers resolve a directory to its owner. The keys are in [Core Settings](../CONFIGURATION.md#custom-phase-directories); the verb is `phase add` with `--id`, in the [CLI reference](../CLI-TOOLS.md).

`gsd-tools phase add "Product boundary" --id PRODUCT-BOUNDARY` creates
`.planning/phases/CCM-PRODUCT-BOUNDARY-product-boundary/`. The optional
`project_code` prefixes the directory; pass the ID without that prefix.
Add-batch derives custom IDs from its descriptions. Creation validates the
whole batch before writing any directories or updating the roadmap.

Custom IDs must be nonempty and contain no whitespace, colons, path separators,
`..` or NUL, and cannot start with `[`. IDs equivalent to an existing recorded
ID, roadmap declaration or another ID in the batch are refused, including case
and numeric-padding aliases. Prefix pairs such as `SETUP` and `SETUP-2` are
allowed when their directory-owned markers establish separate identities.
IDs in the readers' reserved backlog and icebox ranges are also refused
(for example `0`, `0.5`, `00-00` and `999`); those phases would be hidden from
ordinary phase listings. Digit-leading IDs such as `2FA` and `7B` remain valid.

New custom directories contain a regular UTF-8 `.phase-id` file with the exact
ID, without the project prefix or slug. Readers use that record even after
roadmap edits or archival. Existing markerless custom directories continue to
resolve and can be removed when exactly one known owner matches. An ambiguous
removal or rename refuses and names the candidates. Write the correct owning ID
into the `.phase-id` of that directory to resolve the ambiguity.

An ambiguous owner does not stop a read-only lookup. A markerless directory
could belong to overlapping IDs such as `SETUP` and `SETUP-2`. The longest
declared ID that prefixes the directory name then owns it. Put the exact owning
ID, without the project prefix or title slug, in the directory's `.phase-id` to
pin it. Numeric phases without custom identity records, including their
inserted decimal children, retain numeric renumbering.

`phase add --id` returns a usage error unless effective `phase_naming` is custom;
previously it wrote a directory that readers could not resolve. A project config
shadows global defaults, including when that project config is `{}`. Set custom
naming in the effective project config rather than relying on a shadowed global
default. A corrupt project config reports its parse failure instead.

## Characters that are not permitted in names

The name of a phase folder goes into shell commands of workflows. Thus some
characters are not permitted. These are a backtick, a quotation mark, an
apostrophe, a backslash, a line break, a NUL character and a dollar sign. The
rule is for a phase ID, a phase slug, `project_code` and a phase folder name. It
applies to each phase folder, not only to custom IDs. It also applies to an
archive folder that contains the phase folder.

GSD refuses to create such a name. A command that selects a phase through the
phase lookup stops with the name of its folder. A read-only lookup of that phase
stops too. `phase-plan-index` does not stop. These commands also stop when they
read such a folder: `phases list`, `init progress`, `init manager`, `audit-uat`
and `state begin-phase`.

Some commands report the refusal and do not stop at once. `roadmap validate`
reports the folder as `V008` and checks the other phases.
`check verify-failure-directions`, `check tdd.review-checkpoint` and
`review id-seed` give the refusal as their reason.

`phase complete` stops before the first change when the folder of the next phase
has such a name. `phase remove` stops before the first change if it must keep
such a name. `roadmap upgrade` also stops before the first change. With the
bracket convention, it stops if a new folder name has such a character. With the
milestone-prefixed convention, it stops if it must rename such a folder.
`/gsd-cleanup` stops when it lists such a folder. To correct the error, rename the
folder.

A phase ID, a phase slug and `project_code` must also not contain another
control character, such as a tab. A run also refuses a phase folder that has one
in its name.

`validate health`, `validate consistency`, `roadmap analyze`, `state validate`,
`state advance-plan`, `state planned-phase`, `state sync` and `state rebuild`
run to their end. `audit-open` also runs to its end. It escapes the control
characters in the names that it prints. The path of the project is not checked.
