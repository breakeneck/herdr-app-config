# Specs

One file per feature that should work the same on every platform this repo drives:

- **desktop**: the Herdr app's personal mods (`mods/wb-*`, layouts, keys)
- **mobile**: herdr-mobile (`mobile/`, deployed to `server` with `mobile/deploy.sh`)

A spec says what the person sees and the rules behind it (data sources, formulas,
edge cases), not the code. Implement it on each platform from the spec, then fill its
**Status** table with where it lives. When a feature changes, change the spec first,
then every platform listed in it.

Format:

1. `# Name` and one paragraph: what it is for.
2. **What you see**, per platform.
3. **Rules**: where the data comes from, how it's computed, what counts and what doesn't.
4. **Edge cases** already hit.
5. **Status**: platform → files, and anything not done yet.
