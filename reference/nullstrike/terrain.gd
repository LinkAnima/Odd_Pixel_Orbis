class_name Terrain
extends Node3D
## Procedural course terrain: a WORLD_SIZE square of low-poly neon hologram with the playable
## PLAY_SIZE square in the middle. The ring around it is scenery that the fog swallows (levels.gd
## sets a 2.5 km visible range), so the map edge is never seen. The shape comes from the level's
## "gen" settings (levels.gd): layered noise plus gameplay features (ridges with passes, canyons,
## craters, mesas, escarpments, peaks, basins, dunes, terraces, flattened town sites).
## Collision and line of sight go through height_at, which also counts the sea (sea_level) and
## solid structures (add_box: buildings, oil platforms). No physics bodies.

const WORLD_SIZE := 11000.0  # metres across the whole map: PLAY_SIZE + 2 x (fog range + 500 m), so the edge stays hidden
const PLAY_SIZE := 5000.0    # playable square in the middle
const RES := 470             # cells per side -> ~23 m triangles, deliberately low-poly
const BOUNDARY_LIFT := 0.6   # m the playable-boundary line floats above the ground
const BOUNDARY_STEP := 20.0  # m between boundary line samples

## Built terrains by gen settings, so restarts don't regenerate (~1 s per course).
static var _cache := {}
## Heightmaps are also kept on disk, so a sector only generates the first time it's ever
## loaded. Bump CACHE_VERSION when the height function changes, or old shapes come back.
const CACHE_DIR := "user://terrain_cache"
const CACHE_VERSION := 1

var heights := PackedFloat32Array()
var cell := WORLD_SIZE / RES
var size := WORLD_SIZE
var half := WORLD_SIZE * 0.5
## Half-width of the playable square: walls, clamp_to_arena, briefing map.
var play_half := PLAY_SIZE * 0.5
## Hard ceiling for the pilot (m, absolute).
var ceiling := 1200.0
var max_height := 300.0
var source_name := "procedural"
## Water surface (m). -INF = no sea. Set by main.gd before anything is placed.
var sea_level := -INF

const BOX_CELL := 64.0       # bucket size (m) for the solid-structure lookup

var _gen: Dictionary
var _noise: FastNoiseLite
var _ridged: FastNoiseLite
var _flat_floor := {}        # feature index -> auto floor height for "flatten" features
# solid structures: 5 floats per box (min x, min z, max x, max z, top y), bucketed by BOX_CELL
var _boxes := PackedFloat32Array()
var _box_cells := {}         # Vector2i -> PackedInt32Array of box indices


func build(gen: Dictionary) -> void:
	_gen = gen
	var key := str(gen)
	var mesh: ArrayMesh
	if _cache.has(key):
		var c: Dictionary = _cache[key]
		heights = c["heights"]
		mesh = c["mesh"]
		max_height = c["max_height"]
	else:
		if not _load_disk(key):
			_generate()
			_save_disk(key)
		max_height = 1.0
		for h in heights:
			max_height = maxf(max_height, h)
		mesh = _build_mesh()
		_cache[key] = {"heights": heights, "mesh": mesh, "max_height": max_height}
	ceiling = maxf(1200.0, max_height + 600.0)
	source_name = String(gen.get("name", "procedural"))
	var mi := MeshInstance3D.new()
	mi.mesh = mesh
	var mat := ShaderMaterial.new()
	mat.shader = preload("res://shaders/neon_terrain.gdshader")
	mat.set_shader_parameter("max_height", max_height)
	mat.set_shader_parameter("low_color", WorldTheme.TERRAIN_LOW)
	mat.set_shader_parameter("high_color", WorldTheme.TERRAIN_HIGH)
	mat.set_shader_parameter("edge_color", WorldTheme.TERRAIN_EDGE)
	mat.set_shader_parameter("contour_color", WorldTheme.TERRAIN_CONTOUR)
	mi.material_override = mat
	mi.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	add_child(mi)
	_build_boundary()


func _disk_path(key: String) -> String:
	return "%s/%d_%d_%d.bin" % [CACHE_DIR, CACHE_VERSION, RES, hash(key + str(WORLD_SIZE))]


func _load_disk(key: String) -> bool:
	var f := FileAccess.open(_disk_path(key), FileAccess.READ)
	if f == null:
		return false
	var n := (RES + 1) * (RES + 1)
	var data := f.get_buffer(n * 4)
	if data.size() != n * 4:
		return false
	heights = data.to_float32_array()   # the noise objects are only needed while generating
	return true


func _save_disk(key: String) -> void:
	DirAccess.make_dir_recursive_absolute(CACHE_DIR)
	var f := FileAccess.open(_disk_path(key), FileAccess.WRITE)
	if f != null:
		f.store_buffer(heights.to_byte_array())


func _idx(i: int, j: int) -> int:
	return j * (RES + 1) + i


# --- height function ---------------------------------------------------------

func _f(key: String, default: float) -> float:
	return float(_gen.get(key, default))


func _generate() -> void:
	var seed_value := int(_gen.get("seed", 7))
	_noise = FastNoiseLite.new()
	_noise.seed = seed_value
	_noise.noise_type = FastNoiseLite.TYPE_SIMPLEX_SMOOTH
	_noise.fractal_type = FastNoiseLite.FRACTAL_FBM
	_noise.fractal_octaves = int(_gen.get("octaves", 5))
	_noise.frequency = _f("freq", 0.0007)
	_ridged = FastNoiseLite.new()
	_ridged.seed = seed_value + 1
	_ridged.fractal_type = FastNoiseLite.FRACTAL_RIDGED
	_ridged.fractal_octaves = 3
	_ridged.frequency = _f("rough_freq", 0.0012)
	# "flatten" without a floor levels to the natural ground height at its centre
	var feats: Array = _gen.get("features", [])
	for k in feats.size():
		var fd: Dictionary = feats[k]
		if String(fd["type"]) == "flatten" and not fd.has("floor"):
			var c: Vector2 = fd["centre"]
			_flat_floor[k] = _noise_height(c.x, c.y) + float(fd.get("lift", 0.0))
	heights.resize((RES + 1) * (RES + 1))
	for j in RES + 1:
		for i in RES + 1:
			heights[_idx(i, j)] = _height(-half + i * cell, -half + j * cell)


## Ground height at (x, z) before any gridding: noise, then each feature in order.
func _height(x: float, z: float) -> float:
	var h := _noise_height(x, z)
	var feats: Array = _gen.get("features", [])
	for k in feats.size():
		var fd: Dictionary = feats[k]
		match String(fd["type"]):
			"flatten": h = _flatten(fd, x, z, h, float(fd.get("floor", _flat_floor.get(k, 0.0))))
			"ridge": h += _ridge(fd, x, z)
			"escarpment": h += _escarpment(fd, x, z)
			"crater": h = _crater(fd, x, z, h)
			"mesa": h = _mesa(fd, x, z, h)
			"canyon": h = _canyon(fd, x, z, h)
			"peak": h += _peak(fd, x, z)
			"basin": h = _basin(fd, x, z, h)
			"dunes": h += _dunes(fd, x, z)
			"terraces": h = _terraces(fd, x, z, h)
	return h


func _noise_height(x: float, z: float) -> float:
	var n := _noise.get_noise_2d(x, z) * 0.5 + 0.5
	var r := _ridged.get_noise_2d(x, z) * 0.5 + 0.5
	return _f("floor", 0.0) + pow(n, _f("exponent", 1.5)) * _f("base", 200.0) + r * _f("rough", 50.0)


## A level site (a town, a harbour): flat at "floor" m (or the natural height at its centre,
## plus "lift"), "radius" m across a circle or, with "size" (Vector2), a rectangle; "edge" m blend.
func _flatten(fd: Dictionary, x: float, z: float, h: float, floor_h: float) -> float:
	var c: Vector2 = fd["centre"]
	var e := float(fd.get("edge", 250.0))
	var d: float
	if fd.has("size"):
		var hs: Vector2 = (fd["size"] as Vector2) * 0.5
		var q := (Vector2(x, z) - c).abs() - hs
		d = Vector2(maxf(q.x, 0.0), maxf(q.y, 0.0)).length()
	else:
		d = maxf(Vector2(x, z).distance_to(c) - float(fd["radius"]), 0.0)
	return lerpf(h, floor_h, 1.0 - smoothstep(0.0, e, d))


## A mountain: "height" m at the centre falling to 0 at "radius". "sharp" > 1 makes a needle,
## < 1 a broad dome. "summit" m: a flat top of that radius.
func _peak(fd: Dictionary, x: float, z: float) -> float:
	var c: Vector2 = fd["centre"]
	var r := float(fd["radius"])
	var d := Vector2(x, z).distance_to(c)
	if d >= r:
		return 0.0
	var sharp := float(fd.get("sharp", 1.5))
	var prof := _dome(1.0 - d / r, sharp)
	var sr := float(fd.get("summit", 0.0))
	if sr > 0.0:
		var cap := _dome(1.0 - minf(sr / r, 1.0), sharp)
		prof = minf(prof, cap) / maxf(cap, 0.0001)
	return float(fd["height"]) * prof


func _dome(s: float, sharp: float) -> float:
	return pow(s * s * (3.0 - 2.0 * s), sharp)


## A flat floor at "floor" m (lake bed, salt pan) out to "radius", blending back over "edge" m.
func _basin(fd: Dictionary, x: float, z: float, h: float) -> float:
	var c: Vector2 = fd["centre"]
	var r := float(fd["radius"])
	var k := 1.0 - smoothstep(r, r + float(fd.get("edge", 200.0)), Vector2(x, z).distance_to(c))
	return lerpf(h, float(fd["floor"]), k)


## Sand dunes: "amp" m waves every "wavelength" m across direction "angle" (rad), each with a
## long windward slope and a short slip face, wandering with the noise ("warp").
func _dunes(fd: Dictionary, x: float, z: float) -> float:
	var a := float(fd.get("angle", 0.0))
	var u := x * cos(a) + z * sin(a)
	var warp := _noise.get_noise_2d(x * 0.6 + 999.0, z * 0.6) * float(fd.get("warp", 0.35))
	var t := fposmod(u / float(fd.get("wavelength", 260.0)) + warp, 1.0)
	var prof := smoothstep(0.0, 0.78, t) if t < 0.78 else 1.0 - smoothstep(0.78, 1.0, t)
	return float(fd.get("amp", 45.0)) * prof


## Stepped ground: heights snap to flat shelves every "step" m (from "offset"), with "riser"
## (0..1 of a step) of slope between them. "strength" 0..1 blends with the natural slope.
## Optional "centre" / "radius" limit it to a circle (a ziggurat), fading out at the edge.
func _terraces(fd: Dictionary, x: float, z: float, h: float) -> float:
	var mask := 1.0
	if fd.has("centre"):
		var r := float(fd["radius"])
		mask = 1.0 - smoothstep(r * 0.85, r, Vector2(x, z).distance_to(fd["centre"]))
	var step := float(fd.get("step", 35.0))
	var off := float(fd.get("offset", 7.0))
	var t := (h - off) / step
	var base := floorf(t)
	var ht := off + (base + smoothstep(1.0 - float(fd.get("riser", 0.25)), 1.0, t - base)) * step
	return lerpf(h, ht, float(fd.get("strength", 0.85)) * mask)


## A long ridge (the defence line) with passes cut through it. Runs along x, centred on z,
## optionally rotated by "angle" (rad) and bent by a sine ("curve" m, "curve_freq").
## passes: positions along the ridge; pass_width m; pass_depth 0..1 of the ridge removed.
func _ridge(fd: Dictionary, x: float, z: float) -> float:
	var a := float(fd.get("angle", 0.0))
	var u := x * cos(a) + z * sin(a)
	var v := -x * sin(a) + z * cos(a)
	var centre := float(fd.get("z", 0.0)) + float(fd.get("curve", 0.0)) * sin(u * float(fd.get("curve_freq", 0.001)))
	var k := float(fd["height"]) * exp(-pow((v - centre) / float(fd.get("width", 230.0)), 2.0))
	var pw := float(fd.get("pass_width", 140.0))
	var pd := float(fd.get("pass_depth", 0.9))
	for px: float in fd.get("passes", []):
		k *= 1.0 - pd * exp(-pow((u - px) / pw, 2.0))
	return k


## A step up to higher ground north of z (-z side), with gullies (ramps) cut into the face.
func _escarpment(fd: Dictionary, x: float, z: float) -> float:
	var zc := float(fd.get("z", 0.0)) + float(fd.get("curve", 0.0)) * sin(x * float(fd.get("curve_freq", 0.0015)))
	var w := float(fd.get("width", 90.0))
	var t := clampf((zc - z) / (2.0 * w) + 0.5, 0.0, 1.0)
	var step := float(fd["height"]) * t * t * (3.0 - 2.0 * t)
	var gw := float(fd.get("gully_width", 120.0))
	var gd := float(fd.get("gully_depth", 0.75))
	var near_face := exp(-pow((z - zc) / (w * 3.0), 2.0))
	for gx: float in fd.get("gullies", []):
		step *= 1.0 - gd * near_face * exp(-pow((x - gx) / gw, 2.0))
	return step


## A ring crater: raised rim with breaches (gaps, by angle in degrees, atan2(z, x): 90 = south)
## and a flattened bowl inside at "floor" m. "bowl": false keeps the ground inside as it is
## (just a ring); a negative "rim" digs a ring trench (a moat), and its breaches are causeways.
func _crater(fd: Dictionary, x: float, z: float, h: float) -> float:
	var c: Vector2 = fd["centre"]
	var dx := x - c.x
	var dz := z - c.y
	var d := sqrt(dx * dx + dz * dz)
	var radius := float(fd["radius"])
	var rim := float(fd["rim"]) * exp(-pow((d - radius) / float(fd.get("rim_width", 140.0)), 2.0))
	var ang := atan2(dz, dx)
	var bw := float(fd.get("breach_width", 160.0)) / radius
	for bd: float in fd.get("breaches", []):
		var da := absf(wrapf(ang - deg_to_rad(bd), -PI, PI))
		rim *= 1.0 - 0.92 * exp(-pow(da / bw, 2.0))
	if not bool(fd.get("bowl", true)):
		return h + rim
	var bowl := 1.0 - smoothstep(radius * 0.55, radius * 0.9, d)
	return lerpf(h, float(fd.get("floor", 20.0)) + (h - _f("floor", 0.0)) * 0.15, bowl) + rim


## A flat-topped mesa at "top" m (absolute), radius m with an "edge" m cliff.
func _mesa(fd: Dictionary, x: float, z: float, h: float) -> float:
	var c: Vector2 = fd["centre"]
	var d := Vector2(x, z).distance_to(c)
	var r := float(fd["radius"])
	var k := 1.0 - smoothstep(r, r + float(fd.get("edge", 60.0)), d)
	return lerpf(h, maxf(h, float(fd["top"])), k)


## A canyon carved along a polyline ("points"): flat floor at "floor" m, "width" m across,
## "bank" m of sloping wall either side.
func _canyon(fd: Dictionary, x: float, z: float, h: float) -> float:
	var pts: Array = fd["points"]
	var p := Vector2(x, z)
	var d := INF
	for k in pts.size() - 1:
		d = minf(d, _seg_dist(p, pts[k], pts[k + 1]))
	var hw := float(fd.get("width", 180.0)) * 0.5
	var t := 1.0 - smoothstep(hw, hw + float(fd.get("bank", 120.0)), d)
	return lerpf(h, minf(h, float(fd.get("floor", 30.0))), t)


func _seg_dist(p: Vector2, a: Vector2, b: Vector2) -> float:
	var ab := b - a
	var t := clampf((p - a).dot(ab) / maxf(ab.length_squared(), 0.001), 0.0, 1.0)
	return p.distance_to(a + ab * t)


# --- queries -------------------------------------------------------------------

## The solid surface at (x, z): ground, sea or the top of a structure, whichever is highest.
## Everything collides with and sights over this.
func height_at(x: float, z: float) -> float:
	var h := maxf(ground_at(x, z), sea_level)
	if not _box_cells.is_empty():
		var key := Vector2i(floori(x / BOX_CELL), floori(z / BOX_CELL))
		if _box_cells.has(key):
			for b: int in _box_cells[key]:
				var o := b * 5
				if x >= _boxes[o] and x <= _boxes[o + 2] and z >= _boxes[o + 1] and z <= _boxes[o + 3]:
					h = maxf(h, _boxes[o + 4])
	return h


## Adds a solid axis-aligned block from the ground up to `top` (m): a building, a platform deck.
func add_box(min_xz: Vector2, max_xz: Vector2, top: float) -> void:
	var b := _boxes.size() / 5
	_boxes.append_array(PackedFloat32Array([min_xz.x, min_xz.y, max_xz.x, max_xz.y, top]))
	for i in range(floori(min_xz.x / BOX_CELL), floori(max_xz.x / BOX_CELL) + 1):
		for j in range(floori(min_xz.y / BOX_CELL), floori(max_xz.y / BOX_CELL) + 1):
			var key := Vector2i(i, j)
			if not _box_cells.has(key):
				_box_cells[key] = PackedInt32Array()
			var arr: PackedInt32Array = _box_cells[key]
			arr.append(b)
			_box_cells[key] = arr


## True if (x, z) is inside a structure's footprint.
func in_structure(x: float, z: float, margin: float = 0.0) -> bool:
	if _box_cells.is_empty():
		return false
	var key := Vector2i(floori(x / BOX_CELL), floori(z / BOX_CELL))
	if not _box_cells.has(key):
		return false
	for b: int in _box_cells[key]:
		var o := b * 5
		if x >= _boxes[o] - margin and x <= _boxes[o + 2] + margin and z >= _boxes[o + 1] - margin and z <= _boxes[o + 3] + margin:
			return true
	return false


func has_sea() -> bool:
	return sea_level > -1e9


## Height of the bare triangulated ground at (x, z) (no sea, no structures).
func ground_at(x: float, z: float) -> float:
	var gx := clampf((x + half) / cell, 0.0, RES - 0.001)
	var gz := clampf((z + half) / cell, 0.0, RES - 0.001)
	var i := int(gx)
	var j := int(gz)
	var fx := gx - i
	var fz := gz - j
	var h00 := heights[_idx(i, j)]
	var h10 := heights[_idx(i + 1, j)]
	var h01 := heights[_idx(i, j + 1)]
	var h11 := heights[_idx(i + 1, j + 1)]
	if fx >= fz:
		return h00 + (h10 - h00) * fx + (h11 - h10) * fz
	return h00 + (h11 - h01) * fx + (h01 - h00) * fz


## Steepness at (x, z): rise per metre of the steepest direction (0 = flat, 1 = 45 deg).
func slope_at(x: float, z: float) -> float:
	var e := cell
	var dx := ground_at(x + e, z) - ground_at(x - e, z)
	var dz := ground_at(x, z + e) - ground_at(x, z - e)
	return Vector2(dx, dz).length() / (2.0 * e)


func line_of_sight(a: Vector3, b: Vector3, steps: int = 24) -> bool:
	for s in range(1, steps):
		var p := a.lerp(b, float(s) / steps)
		if height_at(p.x, p.z) > p.y:
			return false
	return true


## Keeps a point inside the playable square.
func clamp_to_arena(p: Vector3, margin: float = 10.0) -> Vector3:
	var lim := play_half - margin
	return Vector3(clampf(p.x, -lim, lim), p.y, clampf(p.z, -lim, lim))


# --- mesh ----------------------------------------------------------------------

func _v(i: int, j: int) -> Vector3:
	return Vector3(-half + i * cell, heights[_idx(i, j)], -half + j * cell)


## Flat-shaded triangles with barycentric coordinates in COLOR (they drive the wireframe in
## neon_terrain.gdshader). Built straight into arrays: ~440k triangles.
func _build_mesh() -> ArrayMesh:
	var n := RES * RES * 6
	var verts := PackedVector3Array()
	verts.resize(n)
	# inlined (no _v() calls, locals instead of members): this loop runs 220k times
	var hs := heights
	var w := RES + 1
	var c := cell
	var o := -half
	var v := 0
	for j in RES:
		var z0 := o + j * c
		var z1 := o + (j + 1) * c
		var r0 := j * w
		var r1 := r0 + w
		for i in RES:
			var x0 := o + i * c
			var x1 := o + (i + 1) * c
			var v00 := Vector3(x0, hs[r0 + i], z0)
			var v11 := Vector3(x1, hs[r1 + i + 1], z1)
			verts[v] = v00
			verts[v + 1] = Vector3(x1, hs[r0 + i + 1], z0)
			verts[v + 2] = v11
			verts[v + 3] = v00
			verts[v + 4] = v11
			verts[v + 5] = Vector3(x0, hs[r1 + i], z1)
			v += 6
	# the barycentric pattern is the same for every triangle: double it up instead of looping
	var cols := PackedColorArray([Color(1, 0, 0), Color(0, 1, 0), Color(0, 0, 1)])
	while cols.size() * 2 <= n:
		cols.append_array(cols)
	cols.append_array(cols.slice(0, n - cols.size()))
	var arrays := []
	arrays.resize(Mesh.ARRAY_MAX)
	arrays[Mesh.ARRAY_VERTEX] = verts
	arrays[Mesh.ARRAY_COLOR] = cols
	var am := ArrayMesh.new()
	am.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES, arrays)
	return am


## Glowing line along the playable boundary, following the ground.
func _build_boundary() -> void:
	var im := ImmediateMesh.new()
	im.surface_begin(Mesh.PRIMITIVE_LINES, Neon.add(WorldTheme.ARENA_EDGE, 3.0, 1.0))
	var steps := int(play_half * 2.0 / BOUNDARY_STEP)
	var corners: Array[Vector2] = [
		Vector2(-play_half, -play_half), Vector2(play_half, -play_half),
		Vector2(play_half, play_half), Vector2(-play_half, play_half),
	]
	for k in 4:
		var a := corners[k]
		var b := corners[(k + 1) % 4]
		var prev := Vector3(a.x, height_at(a.x, a.y) + BOUNDARY_LIFT, a.y)
		for s in range(1, steps + 1):
			var p2 := a.lerp(b, float(s) / steps)
			var p := Vector3(p2.x, height_at(p2.x, p2.y) + BOUNDARY_LIFT, p2.y)
			im.surface_add_vertex(prev)
			im.surface_add_vertex(p)
			prev = p
	im.surface_end()
	var mi := MeshInstance3D.new()
	mi.mesh = im
	mi.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	add_child(mi)
