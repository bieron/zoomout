Haphazardly vibecoded tool for downloading password protected recordings from Zoom Cloud.

Expects to be fed a csv file with url and password (see `./example.csv`).

Requires `node` and `playwright` npm module.

Currently has a hardcoded dependency on `firefox` browser but can be easily edited to use another browser e.g. `chromium`.

See `head ./download-videos-outta-zoom.js` for how to run.
