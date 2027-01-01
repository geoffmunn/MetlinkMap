# Metlink live map

A map of the Wellington region showing where every Metlink bus, train and ferry
is right now. Each vehicle is an icon for its kind of service, in its route's
colour, gliding along the road or rail line it is running on.

## Running it

You need [Node.js](https://nodejs.org) 20.12 or newer. There is nothing to install.

```sh
node server.js
```

Then open <http://127.0.0.1:3000>. (If port 3000 is busy the server picks the
next free one and prints the address.)

## Settings

Settings live in a file named `.env` next to `server.js`. It is listed in
`.gitignore`, so the API key is never committed. `.env.example` is a template.

| Setting | What it does | Default |
| --- | --- | --- |
| `METLINK_API_KEY` | Your key from <https://opendata.metlink.org.nz>. Required. | |
| `PORT` | Port to serve on. | `3000` |
| `HOST` | Address to listen on. Use `0.0.0.0` to open the map from a phone on the same Wi-Fi. | `127.0.0.1` |

## Hosting on Fly.io

`fly.toml` and `Dockerfile` set this up. Two things differ from running it at home:

- There is no `.env` file on the host, so the key is stored as a secret named
  `METLINK_API_KEY`: in the Fly dashboard under the app's **Secrets**, or with
  `fly secrets set METLINK_API_KEY=your-key`.
- `fly.toml` sets `HOST` to `0.0.0.0` and `PORT` to `8080`, which is where Fly's
  proxy looks for the app.

The machine stops when nobody is watching and starts again on the next visit,
which takes a few seconds while it downloads the timetable.

## Using the map

- Click a vehicle to see its route, destination, speed and how full it is, and
  to draw its route on the map. **Follow** keeps the map centred on it.
- The chips at the top left show or hide buses, trains and ferries, and count
  how many of each are running.
- The button under the zoom controls switches the background map.
- The address bar keeps the current view, so a reload or a bookmark returns to it.

## How it works

The page never talks to Metlink directly. `server.js` does, for three reasons:
the API key stays on the server, Metlink sees one caller however many tabs are
open (at most one request every 1.5 seconds, against a limit of ten a second),
and Metlink's timetable download cannot be fetched from a browser.

| File | Job |
| --- | --- |
| `server.js` | Serves the page, `/api/vehicles` (live positions) and `/api/static` (routes and route shapes). |
| `lib/gtfs.js` | Downloads Metlink's GTFS timetable zip, keeps it in `.cache/`, and checks for a new one every half hour. |
| `public/js/geo.js` | Map maths, and snapping a GPS position onto a route shape. |
| `public/js/motion.js` | Turns a vehicle's occasional position reports into smooth movement. |
| `public/js/fleet.js` | Keeps track of every vehicle from one update to the next. |
| `public/js/icons.js` | Draws the vehicle icons. |
| `public/js/app.js` | The map, the drawing loop and the controls. |

### Why vehicles are shown a few seconds behind

A bus reports its position about every 5 seconds and a train about every 30,
and each report takes a few seconds more to reach Metlink's feed. To move an
icon smoothly between reports without guessing where it will go next (and then
jumping back when the guess is wrong), each vehicle is drawn slightly in the
past: typically 15 to 20 seconds for a bus and about 45 for a train. The
selected vehicle's card shows the exact figure.

If a vehicle's reports stop for a while, its icon waits where it was last
reported, then makes up the lost time by running faster than the vehicle
really went (never more than two and a half times as fast). The trade-offs are
set in `TUNING` at the top of `public/js/motion.js`.

## Credits

- Vehicle positions and timetable: [Metlink open data](https://opendata.metlink.org.nz).
  This is not an official Metlink site.
- Map data: © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors,
  with tiles from [OpenFreeMap](https://openfreemap.org).
- Map drawing: [MapLibre GL JS](https://maplibre.org), loaded from a CDN.
