class_name Levels
extends RefCounted
## Courses. main.gd builds `Levels.course(Main.level)` (menu > SECTOR). Training uses RIDGE.
## Every course is an 11 km procedural map (terrain.gd) with the 5 km playable square in the
## middle and depth fog that closes in at FOG_END, so the map edge is never seen.
## Coordinates are metres, x east, z south (the briefing map's "N ^" is -z), authored in a 3 km
## frame (+-1500) that course() spreads to the play area. Features that run off-map (canyons)
## should reach +-3300 authored (the map edge after spreading), or their ends show through the fog.
##   kind / threat: menu labels; threat 1-5, 4+ shows as TOUGH
##   gen:       terrain.gd settings: seed, floor, base, exponent, freq, rough, rough_freq, octaves,
##              features [{type: ridge | escarpment | crater | mesa | canyon | peak | basin |
##              dunes | terraces | flatten, ...}] (see each _feature function in terrain.gd)
##   props:     props.gd counts per kind (pine, broadleaf, shrub, rock, crystal), seed, treeline (m)
##   sea:       {level, wave, speed}: an animated ocean; the sea surface is solid (structures.gd)
##   towns:     [{centre, size, block, street, height, towers, tower_height, density, style, seed}]
##              solid buildings on a street grid; style town | city | industrial
##   platforms: [{xz, deck, size, yaw}] oil platforms standing in the sea (solid decks)
##   targets:   [kind, xz], BUNKER 8 / REACTOR 6 / RADAR 5 / DEPOT 3 strikes (strike_target.gd).
##              At most 6 (the HUD's objective list). Inside a building or platform = on its roof / deck.
##   turrets:   [kind, xz], FLAK / LASER (turret.gd). Tanks scatter in tank_field / tank_base (x, z, w, d).
##   spares_mult: share of the difficulty's spares this course hands out (tough courses < 1)
## Anything left out comes from DEFAULTS. Optional: fog_begin, fog_end, fog_curve, cam_far,
## menu_target (xz), menu_views.

## Layouts below are authored in a 3 km frame (+-1500) and spread out by this factor when a
## course loads (course()), so they fill the 5 km play area. It scales every horizontal
## position and size (launch, stations, UAV orbits, targets, turrets, tank areas, lanes, and
## the terrain features under them) but no heights, and no weapon or jammer ranges.
## A course can set its own "spread"; 1.0 = as authored.
const SPREAD := 1.6667
## Feature keys that are horizontal distances (scaled by spread), and ones that are frequencies along x.
const FEATURE_LENGTHS := ["z", "width", "pass_width", "curve", "gully_width", "radius", "rim_width",
	"breach_width", "edge", "bank", "summit", "wavelength"]
const FEATURE_FREQS := ["curve_freq"]

## Extra targets (add_extra_targets): a course ends up with authored x target_mult of them.
## Distances are in world metres (after spreading).
const TARGET_MULT := 2.0
const EXTRA_KINDS := ["DEPOT", "DEPOT", "RADAR", "RADAR", "REACTOR", "BUNKER"]   # lighter kinds more often
const EXTRA_NEAR := 260.0          # companion distance from its authored target...
const EXTRA_FAR := 700.0           # ...up to this
const EXTRA_GAP := 190.0           # from any other target (jammer clouds overlap less)
const EXTRA_STATION_GAP := 170.0
const EXTRA_TURRET_GAP := 85.0
const EXTRA_LAUNCH_CLEAR := 1200.0
const EXTRA_EDGE := 150.0          # keep this far inside the playable edge
const EXTRA_MAX_SLOPE := 0.7

## What a course gets for anything it leaves out.
const DEFAULTS := {
	"kind": "TERRAIN",
	"threat": 2,
	"launch": Vector3(0, 0, 1300),
	"stations": [
		{"xz": Vector2(-650, 800), "required": 50},
		{"xz": Vector2(700, 700), "required": 60},
		{"xz": Vector2(-200, -550), "required": 75},
	],
	"uav_patrols": [
		{"xz": Vector2(-450, -1000), "r": 420.0, "dir": 1.0},
		{"xz": Vector2(550, -1000), "r": 420.0, "dir": -1.0},
	],
	"tank_count": 20,
	"tank_field": Rect2(-1300.0, 250.0, 2600.0, 800.0),
	"tank_base": Rect2(-1300.0, -1400.0, 2600.0, 1000.0),
	"lanes": [],
	"lane_label": "LANE",
	"props": {"seed": 1, "pine": 1800, "broadleaf": 900, "shrub": 2600, "rock": 900, "treeline": 300.0},
	"spares_mult": 1.0,
}

const FOG_BEGIN := 300.0     # m: clear air up to here
const FOG_END := 2500.0      # m: fully fogged (the visible range)
const FOG_CURVE := 1.6       # >1 keeps the middle distance clearer, closing in late
const CAM_FAR := 3200.0      # nothing past the fog needs drawing
## front-end orbit (radius, height above the target, fov) for title / menu / briefing
const MENU_VIEWS := [Vector3(1100.0, 320.0, 62.0), Vector3(1500.0, 650.0, 58.0), Vector3(650.0, 1500.0, 60.0)]

const LIST := [
	# --- 0: RIDGE. The original course: a defence ridge across the middle with three passes.
	{
		"name": "RIDGE",
		"threat": 2,
		"title": "KINETIC CHAOS",
		"summary": "Break the ridge defence line and strike every target.",
		"objective": "Destroy every target behind the ridge. Kamikaze strikes only.",
		"gen": {"name": "ridge", "seed": 7, "features": [
			{"type": "ridge", "z": 0.0, "height": 120.0, "width": 230.0, "passes": [-900.0, 50.0, 950.0]},
		]},
		"props": {"seed": 11, "pine": 2600, "broadleaf": 900, "shrub": 3000, "rock": 700, "treeline": 240.0},
		"launch": Vector3(0, 0, 1250),
		"stations": [
			{"xz": Vector2(-650, 650), "required": 50},
			{"xz": Vector2(700, 450), "required": 60},
			{"xz": Vector2(-300, -450), "required": 75},   # behind the defence line: risky but valuable
		],
		"uav_patrols": [
			{"xz": Vector2(-450, -1000), "r": 420.0, "dir": 1.0},
			{"xz": Vector2(550, -1000), "r": 420.0, "dir": -1.0},
		],
		"targets": [
			["BUNKER", Vector2(-700, -1050)], ["REACTOR", Vector2(250, -1250)],
			["RADAR", Vector2(900, -800)], ["DEPOT", Vector2(-150, -750)],
		],
		# a flak + laser pair guarding each pass, lasers on the ridge between, two deep defences
		"turrets": [
			["FLAK", Vector2(-730, 30)], ["FLAK", Vector2(-1070, -20)],
			["FLAK", Vector2(220, -30)], ["LASER", Vector2(-120, 20)],
			["FLAK", Vector2(780, 10)], ["LASER", Vector2(1120, -30)],
			["LASER", Vector2(-430, 0)], ["LASER", Vector2(500, 0)],
			["LASER", Vector2(250, -1050)], ["FLAK", Vector2(-650, -850)],
		],
		"tank_count": 20,
		"tank_field": Rect2(-1250.0, 130.0, 2500.0, 560.0),
		"tank_base": Rect2(-1250.0, -1350.0, 2500.0, 1150.0),
		"lanes": [Vector2(-900, 0), Vector2(50, 0), Vector2(950, 0)],
		"lane_label": "PASS",
	},
	# --- 1: CANYON. A high plateau split by a winding canyon running north, with a side canyon
	# to the east. Turrets hold the rims; the base sits on the canyon floor and the plateau.
	{
		"name": "CANYON",
		"threat": 3,
		"title": "FAULT LINE",
		"summary": "Thread the canyon under the rim guns and hit the base at its head.",
		"objective": "Fly the canyon, break the rim defences and destroy every target. Kamikaze strikes only.",
		"gen": {"name": "canyon", "seed": 21, "floor": 173.0, "base": 140.0, "rough": 70.0, "features": [
			{"type": "canyon", "floor": 27.0, "width": 190.0, "bank": 110.0, "points": [
				Vector2(-300, 5600), Vector2(-200, 4500), Vector2(100, 1500), Vector2(-350, 700), Vector2(250, -100),
				Vector2(-300, -800), Vector2(150, -1500), Vector2(0, -4500), Vector2(100, -5600)]},
			{"type": "canyon", "floor": 43.0, "width": 150.0, "bank": 100.0, "points": [
				Vector2(250, -100), Vector2(1100, -600), Vector2(1400, -1400), Vector2(1800, -4000), Vector2(2100, -5600)]},
		]},
		"props": {"seed": 23, "pine": 900, "broadleaf": 300, "shrub": 3200, "rock": 1800, "crystal": 250, "treeline": 300.0},
		"launch": Vector3(80, 0, 1300),
		"stations": [
			{"xz": Vector2(120, 1050), "required": 50},     # canyon floor, south
			{"xz": Vector2(-900, 300), "required": 60},     # west plateau
			{"xz": Vector2(800, -1100), "required": 75},    # by the side canyon, behind the guns
		],
		"uav_patrols": [
			{"xz": Vector2(-300, -900), "r": 420.0, "dir": 1.0},
			{"xz": Vector2(900, -900), "r": 380.0, "dir": -1.0},
		],
		"targets": [
			["BUNKER", Vector2(-300, -800)],   # canyon floor
			["REACTOR", Vector2(150, -1350)],  # canyon head
			["RADAR", Vector2(-800, -1250)],   # west plateau
			["DEPOT", Vector2(1100, -600)],    # side canyon
		],
		"turrets": [
			["FLAK", Vector2(-650, 700)], ["LASER", Vector2(-50, 650)],
			["FLAK", Vector2(550, -50)], ["LASER", Vector2(-50, -150)],
			["LASER", Vector2(-650, -800)], ["FLAK", Vector2(0, -750)],
			["LASER", Vector2(450, -1450)], ["FLAK", Vector2(-200, -1400)],
			["LASER", Vector2(1100, -250)], ["FLAK", Vector2(1450, -900)],
		],
		"tank_count": 20,
		"tank_field": Rect2(-1300.0, 200.0, 2600.0, 900.0),
		"tank_base": Rect2(-1300.0, -1400.0, 2600.0, 1100.0),
		"lanes": [Vector2(-350, 700), Vector2(250, -100), Vector2(1100, -600)],
		"lane_label": "CANYON",
	},
	# --- 2: CRATER. A ring crater with three breaches in its rim. Guns line the rim; the reactor
	# sits in the middle of the bowl.
	{
		"name": "CRATER",
		"threat": 3,
		"title": "IMPACT",
		"summary": "Breach the crater rim and gut the base in the bowl.",
		"objective": "Get inside the crater and destroy every target. Kamikaze strikes only.",
		"gen": {"name": "crater", "seed": 33, "base": 130.0, "rough": 45.0, "features": [
			{"type": "crater", "centre": Vector2(0, -300), "radius": 850.0, "rim": 230.0, "rim_width": 140.0,
				"floor": 23.0, "breaches": [90.0, 210.0, 330.0], "breach_width": 170.0},
		]},
		"props": {"seed": 37, "pine": 1800, "broadleaf": 700, "shrub": 2600, "rock": 1400, "crystal": 120, "treeline": 260.0},
		"launch": Vector3(0, 0, 1300),
		"stations": [
			{"xz": Vector2(-600, 900), "required": 50},
			{"xz": Vector2(700, 850), "required": 60},
			{"xz": Vector2(0, 250), "required": 75},      # inside the bowl, past the south breach
		],
		"uav_patrols": [
			{"xz": Vector2(0, -300), "r": 500.0, "dir": 1.0},
			{"xz": Vector2(0, -300), "r": 950.0, "dir": -1.0},
		],
		"targets": [
			["REACTOR", Vector2(0, -300)], ["BUNKER", Vector2(-350, -550)],
			["RADAR", Vector2(0, -1150)], ["DEPOT", Vector2(350, -100)],
		],
		"turrets": [
			["FLAK", Vector2(736, 125)], ["LASER", Vector2(425, 436)],
			["LASER", Vector2(-425, 436)], ["FLAK", Vector2(-736, 125)],
			["LASER", Vector2(-850, -300)], ["FLAK", Vector2(-425, -1036)],
			["LASER", Vector2(425, -1036)], ["FLAK", Vector2(850, -300)],
			["FLAK", Vector2(-150, -150)], ["LASER", Vector2(250, -600)],
		],
		"tank_count": 20,
		"tank_field": Rect2(-1300.0, 650.0, 2600.0, 600.0),
		"tank_base": Rect2(-700.0, -900.0, 1400.0, 1000.0),
		"lanes": [Vector2(0, 550), Vector2(-736, -725), Vector2(736, -725)],
		"lane_label": "BREACH",
	},
	# --- 3: GAUNTLET. Two parallel ridges with staggered passes: weave through both lines.
	{
		"name": "GAUNTLET", "target_mult": 2.5,
		"threat": 3,
		"title": "DOUBLE TAP",
		"summary": "Two ridge lines, staggered passes. Weave through both.",
		"objective": "Break both ridge lines and destroy every target beyond them. Kamikaze strikes only.",
		"gen": {"name": "gauntlet", "seed": 44, "base": 150.0, "features": [
			{"type": "ridge", "z": 300.0, "height": 130.0, "width": 160.0, "passes": [-800.0, 700.0], "curve": 60.0, "curve_freq": 0.002},
			{"type": "ridge", "z": -550.0, "height": 150.0, "width": 170.0, "passes": [-100.0, 1000.0], "curve": 80.0, "curve_freq": 0.0016},
		]},
		"props": {"seed": 47, "pine": 2200, "broadleaf": 1400, "shrub": 3000, "rock": 800, "treeline": 260.0},
		"launch": Vector3(0, 0, 1300),
		"stations": [
			{"xz": Vector2(-900, 800), "required": 50},
			{"xz": Vector2(900, 750), "required": 60},
			{"xz": Vector2(300, -150), "required": 75},   # between the ridges
		],
		"uav_patrols": [
			{"xz": Vector2(-300, -1100), "r": 400.0, "dir": 1.0},
			{"xz": Vector2(700, -1100), "r": 400.0, "dir": -1.0},
		],
		"targets": [
			["BUNKER", Vector2(-700, -1100)], ["REACTOR", Vector2(500, -1250)],
			["RADAR", Vector2(1100, -900)], ["DEPOT", Vector2(-300, -150)],
		],
		"turrets": [
			["FLAK", Vector2(-650, 260)], ["LASER", Vector2(-950, 330)],
			["FLAK", Vector2(850, 280)], ["LASER", Vector2(550, 320)],
			["FLAK", Vector2(50, -560)], ["LASER", Vector2(-250, -530)],
			["FLAK", Vector2(1150, -540)], ["LASER", Vector2(850, -570)],
			["LASER", Vector2(300, -1100)], ["FLAK", Vector2(-500, -1250)],
		],
		"tank_count": 20,
		"tank_field": Rect2(-1300.0, 450.0, 2600.0, 500.0),
		"tank_base": Rect2(-1300.0, -1400.0, 2600.0, 700.0),
		"lanes": [Vector2(-800, 300), Vector2(700, 300), Vector2(-100, -550), Vector2(1000, -550)],
		"lane_label": "PASS",
	},
	# --- 4: MESAS. A flat desert floor broken by steep flat-topped mesas; targets sit on top.
	{
		"name": "MESAS",
		"threat": 2,
		"title": "MONOLITH",
		"summary": "Weave the mesa field. The targets sit on the tabletops.",
		"objective": "Destroy the targets on the mesa tops. Kamikaze strikes only.",
		"gen": {"name": "mesas", "seed": 55, "base": 70.0, "rough": 25.0, "features": [
			{"type": "mesa", "centre": Vector2(-700, -900), "radius": 240.0, "top": 227.0},
			{"type": "mesa", "centre": Vector2(450, -1100), "radius": 200.0, "top": 253.0},
			{"type": "mesa", "centre": Vector2(900, -500), "radius": 180.0, "top": 193.0},
			{"type": "mesa", "centre": Vector2(-300, -350), "radius": 160.0, "top": 173.0},
			{"type": "mesa", "centre": Vector2(-1000, -100), "radius": 180.0, "top": 207.0},
			{"type": "mesa", "centre": Vector2(300, 200), "radius": 140.0, "top": 163.0},
			{"type": "mesa", "centre": Vector2(-500, 600), "radius": 150.0, "top": 153.0},
			{"type": "mesa", "centre": Vector2(800, 700), "radius": 170.0, "top": 187.0},
			{"type": "mesa", "centre": Vector2(-2200, -1800), "radius": 300.0, "top": 267.0},
			{"type": "mesa", "centre": Vector2(2100, -600), "radius": 260.0, "top": 233.0},
			{"type": "mesa", "centre": Vector2(-2000, 900), "radius": 220.0, "top": 213.0},
			{"type": "mesa", "centre": Vector2(1900, 1600), "radius": 280.0, "top": 247.0},
		]},
		"props": {"seed": 59, "shrub": 3400, "rock": 1600, "crystal": 900, "broadleaf": 150, "treeline": 90.0},
		"launch": Vector3(0, 0, 1300),
		"stations": [
			{"xz": Vector2(-900, 1000), "required": 50},
			{"xz": Vector2(1000, 1100), "required": 60},
			{"xz": Vector2(0, -950), "required": 75},     # deep in the mesa field
		],
		"uav_patrols": [
			{"xz": Vector2(-300, -800), "r": 450.0, "dir": 1.0},
			{"xz": Vector2(600, -700), "r": 400.0, "dir": -1.0},
		],
		"targets": [
			["BUNKER", Vector2(-700, -900)], ["REACTOR", Vector2(450, -1100)],
			["RADAR", Vector2(900, -500)], ["DEPOT", Vector2(-300, -350)],
		],
		"turrets": [
			["LASER", Vector2(-1000, -100)], ["FLAK", Vector2(300, 200)],
			["LASER", Vector2(-500, 600)], ["FLAK", Vector2(800, 700)],
			["FLAK", Vector2(0, -700)], ["LASER", Vector2(-1200, -700)],
			["FLAK", Vector2(1200, -1000)], ["LASER", Vector2(100, -1350)],
			["LASER", Vector2(650, -750)], ["FLAK", Vector2(-350, -1250)],
		],
		"tank_count": 20,
		"tank_field": Rect2(-1300.0, 300.0, 2600.0, 700.0),
		"tank_base": Rect2(-1300.0, -1400.0, 2600.0, 1000.0),
		"lanes": [Vector2(-50, 420), Vector2(-800, 180), Vector2(600, -150)],
		"lane_label": "GAP",
	},
	# --- 5: ESCARPMENT. Lowland to the south, a cliff step up to a plateau base in the north;
	# three gullies are the only ramps up the face.
	{
		"name": "ESCARPMENT",
		"threat": 3,
		"title": "HIGH GROUND",
		"summary": "Climb the gullies up the cliff face and take the plateau.",
		"objective": "Get up the escarpment and destroy every target on the plateau. Kamikaze strikes only.",
		"gen": {"name": "escarpment", "seed": 66, "base": 120.0, "features": [
			{"type": "escarpment", "z": -200.0, "height": 260.0, "width": 90.0, "curve": 120.0, "curve_freq": 0.0015,
				"gullies": [-900.0, 100.0, 1000.0], "gully_width": 120.0, "gully_depth": 0.8},
		]},
		"props": {"seed": 67, "pine": 2400, "broadleaf": 1600, "shrub": 3000, "rock": 1200, "treeline": 340.0},
		"launch": Vector3(0, 0, 1300),
		"stations": [
			{"xz": Vector2(-700, 600), "required": 50},
			{"xz": Vector2(700, 500), "required": 60},
			{"xz": Vector2(-200, -800), "required": 75},   # on the plateau
		],
		"uav_patrols": [
			{"xz": Vector2(-400, -1000), "r": 420.0, "dir": 1.0},
			{"xz": Vector2(600, -1000), "r": 420.0, "dir": -1.0},
		],
		"targets": [
			["BUNKER", Vector2(-600, -900)], ["REACTOR", Vector2(300, -1200)],
			["RADAR", Vector2(1000, -700)], ["DEPOT", Vector2(-1100, -1250)],
		],
		# guns on the cliff lip, one pair over each gully, plus deep defences
		"turrets": [
			["FLAK", Vector2(-750, -380)], ["LASER", Vector2(-1050, -360)],
			["FLAK", Vector2(250, -400)], ["LASER", Vector2(-50, -380)],
			["FLAK", Vector2(1150, -380)], ["LASER", Vector2(850, -360)],
			["LASER", Vector2(-350, -420)], ["LASER", Vector2(100, -900)],
			["FLAK", Vector2(700, -1100)], ["FLAK", Vector2(-750, -1300)],
		],
		"tank_count": 20,
		"tank_field": Rect2(-1300.0, 100.0, 2600.0, 700.0),
		"tank_base": Rect2(-1300.0, -1400.0, 2600.0, 900.0),
		"lanes": [Vector2(-900, -200), Vector2(100, -200), Vector2(1000, -200)],
		"lane_label": "GULLY",
	},

	# ============================================================================================
	# 6-29: the second wave. Roughly easiest first; 22-29 are the tough ones (threat 4-5).
	# ============================================================================================

	# --- 6: OUTSKIRTS. A small town in a valley. Fly the streets: the buildings are solid.
	{
		"name": "OUTSKIRTS", "kind": "URBAN", "threat": 2,
		"title": "SMALL HOURS",
		"summary": "A sleeping town in a valley. Use the streets for cover.",
		"objective": "Hit the targets hidden in the town. The buildings are solid: fly the streets.",
		"gen": {"name": "outskirts", "seed": 201, "base": 180.0, "rough": 40.0, "features": [
			{"type": "flatten", "centre": Vector2(0, -500), "size": Vector2(1300, 900), "edge": 250.0},
			{"type": "peak", "centre": Vector2(-1000, -1100), "radius": 500.0, "height": 160.0},
		]},
		"towns": [{"centre": Vector2(0, -500), "size": Vector2(1200, 800), "block": 120.0, "street": 30.0,
			"height": [8.0, 22.0], "density": 0.75, "style": "town", "seed": 7}],
		"props": {"seed": 203, "pine": 1600, "broadleaf": 1600, "shrub": 2400, "rock": 500, "treeline": 300.0},
		"targets": [
			["BUNKER", Vector2(-300, -700)], ["REACTOR", Vector2(350, -300)],
			["RADAR", Vector2(-1000, -1100)], ["DEPOT", Vector2(200, -850)],
		],
		"turrets": [
			["LASER", Vector2(-150, -400)], ["FLAK", Vector2(450, -650)], ["LASER", Vector2(-450, -200)],
			["FLAK", Vector2(0, -950)], ["FLAK", Vector2(-800, -200)], ["LASER", Vector2(800, -500)],
			["LASER", Vector2(-900, -1000)], ["FLAK", Vector2(-500, 500)], ["FLAK", Vector2(600, 400)],
			["LASER", Vector2(0, 100)],
		],
		"tank_count": 18,
		"tank_base": Rect2(-1300.0, -1400.0, 2600.0, 700.0),
		"lanes": [Vector2(-500, -100), Vector2(500, -100)], "lane_label": "STREET",
	},
	# --- 7: STAIRWAY. A broad hill cut into terraces; the base sits on the top steps.
	{
		"name": "STAIRWAY", "kind": "TERRAIN", "threat": 2,
		"title": "STAIRWAY",
		"summary": "Climb a terraced hillside, one shelf of guns at a time.",
		"objective": "Climb the terraces and destroy the targets on the upper steps.",
		"gen": {"name": "stairway", "seed": 207, "base": 220.0, "rough": 50.0, "features": [
			{"type": "peak", "centre": Vector2(0, -1100), "radius": 1500.0, "height": 260.0, "sharp": 1.2},
			{"type": "terraces", "step": 35.0, "offset": 7.0, "strength": 0.85, "riser": 0.25},
		]},
		"props": {"seed": 209, "pine": 600, "broadleaf": 1600, "shrub": 2400, "rock": 400, "treeline": 420.0},
		"targets": [
			["DEPOT", Vector2(-500, -300)], ["RADAR", Vector2(600, -600)],
			["BUNKER", Vector2(-300, -1000)], ["REACTOR", Vector2(200, -1300)],
		],
		"turrets": [
			["FLAK", Vector2(-800, 0)], ["LASER", Vector2(-200, 50)], ["FLAK", Vector2(400, 0)],
			["LASER", Vector2(1000, 50)], ["LASER", Vector2(-700, -600)], ["FLAK", Vector2(0, -650)],
			["LASER", Vector2(1000, -700)], ["FLAK", Vector2(-800, -1150)], ["LASER", Vector2(600, -1100)],
			["FLAK", Vector2(0, -900)],
		],
		"lanes": [Vector2(-1000, 400), Vector2(0, 400), Vector2(1000, 400)], "lane_label": "STAIR",
	},
	# --- 8: SADDLE. Two big peaks and one saddle between them: the obvious way in, and the guarded one.
	{
		"name": "SADDLE", "kind": "TERRAIN", "threat": 2,
		"title": "SADDLE POINT",
		"summary": "Two mountains, one saddle. Take the pass or go round the shoulders.",
		"objective": "Cross the saddle (or go round the peaks) and destroy the base behind it.",
		"gen": {"name": "saddle", "seed": 211, "base": 150.0, "features": [
			{"type": "peak", "centre": Vector2(-1100, -700), "radius": 1000.0, "height": 480.0, "sharp": 1.3},
			{"type": "peak", "centre": Vector2(1100, -700), "radius": 1000.0, "height": 480.0, "sharp": 1.3},
			{"type": "ridge", "z": -700.0, "height": 300.0, "width": 300.0, "passes": [0.0], "pass_width": 250.0, "pass_depth": 0.75},
		]},
		"props": {"seed": 213, "pine": 2400, "broadleaf": 600, "shrub": 2000, "rock": 900, "treeline": 330.0},
		"targets": [
			["BUNKER", Vector2(-300, -1250)], ["REACTOR", Vector2(300, -1300)],
			["RADAR", Vector2(-1100, -700)], ["DEPOT", Vector2(0, -1000)],
		],
		"turrets": [
			["FLAK", Vector2(-250, -650)], ["FLAK", Vector2(250, -650)], ["LASER", Vector2(-500, -750)],
			["LASER", Vector2(500, -750)], ["LASER", Vector2(0, -400)], ["LASER", Vector2(1100, -700)],
			["FLAK", Vector2(-800, -200)], ["FLAK", Vector2(800, -200)], ["LASER", Vector2(0, -1400)],
			["FLAK", Vector2(600, -1150)],
		],
		"lanes": [Vector2(0, -700), Vector2(-1450, -700), Vector2(1450, -700)], "lane_label": "ROUTE",
	},
	# --- 9: MOONSCAPE. Flat grey plain pocked with craters; the base hides in the bowls.
	{
		"name": "MOONSCAPE", "kind": "TERRAIN", "threat": 2,
		"title": "TRANQUILITY",
		"summary": "A dead plain of craters. Every bowl hides something.",
		"objective": "Find the targets in the crater bowls and destroy them.",
		"gen": {"name": "moonscape", "seed": 217, "base": 60.0, "rough": 25.0, "features": [
			{"type": "crater", "centre": Vector2(-800, -900), "radius": 260.0, "rim": 90.0, "rim_width": 70.0, "floor": 17.0},
			{"type": "crater", "centre": Vector2(300, -1200), "radius": 300.0, "rim": 100.0, "rim_width": 75.0, "floor": 23.0},
			{"type": "crater", "centre": Vector2(900, -500), "radius": 220.0, "rim": 80.0, "rim_width": 60.0, "floor": 29.0},
			{"type": "crater", "centre": Vector2(-300, -400), "radius": 200.0, "rim": 70.0, "rim_width": 55.0, "floor": 31.0},
			{"type": "crater", "centre": Vector2(-1100, 200), "radius": 240.0, "rim": 80.0, "rim_width": 60.0, "floor": 19.0},
			{"type": "crater", "centre": Vector2(500, 300), "radius": 180.0, "rim": 60.0, "rim_width": 50.0, "floor": 27.0},
			{"type": "crater", "centre": Vector2(-400, 700), "radius": 160.0, "rim": 50.0, "rim_width": 45.0, "floor": 33.0},
			{"type": "crater", "centre": Vector2(1200, 1000), "radius": 260.0, "rim": 80.0, "rim_width": 60.0, "floor": 21.0},
			{"type": "crater", "centre": Vector2(-2500, -1500), "radius": 700.0, "rim": 180.0, "floor": 23.0},
			{"type": "crater", "centre": Vector2(2300, -2000), "radius": 800.0, "rim": 200.0, "floor": 29.0},
			{"type": "crater", "centre": Vector2(2000, 1800), "radius": 600.0, "rim": 150.0, "floor": 31.0},
			{"type": "crater", "centre": Vector2(-2200, 1900), "radius": 500.0, "rim": 140.0, "floor": 27.0},
		]},
		"props": {"seed": 219, "rock": 2600, "crystal": 1400, "shrub": 200, "treeline": 9999.0},
		"targets": [
			["BUNKER", Vector2(-800, -900)], ["REACTOR", Vector2(300, -1200)],
			["RADAR", Vector2(900, -500)], ["DEPOT", Vector2(-300, -400)],
		],
		"turrets": [
			["LASER", Vector2(-1060, -900)], ["FLAK", Vector2(-800, -640)], ["LASER", Vector2(600, -1200)],
			["FLAK", Vector2(300, -900)], ["LASER", Vector2(1120, -500)], ["FLAK", Vector2(-300, -200)],
			["LASER", Vector2(-1100, -40)], ["FLAK", Vector2(500, 120)], ["LASER", Vector2(0, -700)],
			["FLAK", Vector2(-400, 540)],
		],
	},
	# --- 10: RIG. Off the coast: an oil field of platforms standing in a rolling sea.
	{
		"name": "RIG", "kind": "OFFSHORE", "threat": 3,
		"title": "BLACK GOLD",
		"summary": "Launch from the beach and take down an oil field standing in the sea.",
		"objective": "Strike the targets on the platform decks. The sea is solid: don't go in.",
		"gen": {"name": "rig", "seed": 223, "floor": -70.0, "base": 40.0, "rough": 15.0, "features": [
			{"type": "peak", "centre": Vector2(0, 2600), "radius": 2200.0, "height": 160.0, "sharp": 0.6},
		]},
		"sea": {"level": 0.0, "wave": 1.0, "speed": 1.0},
		"platforms": [
			{"xz": Vector2(0, -600), "deck": 42.0, "size": 90.0},
			{"xz": Vector2(-700, -1100), "deck": 38.0, "size": 80.0, "yaw": 0.4},
			{"xz": Vector2(650, -1150), "deck": 40.0, "size": 85.0, "yaw": -0.3},
			{"xz": Vector2(100, -1450), "deck": 30.0, "size": 60.0},
			{"xz": Vector2(0, -250), "deck": 20.0, "size": 70.0, "simple": true},
			{"xz": Vector2(-400, -300), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(400, -350), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(-1000, -700), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(1000, -800), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(0, -1100), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(-350, -1350), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(1100, -1350), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(-1200, -1300), "deck": 22.0, "size": 36.0, "simple": true},
		],
		"props": {"seed": 227, "shrub": 1500, "broadleaf": 800, "pine": 400, "rock": 300, "treeline": 9999.0},
		"stations": [
			{"xz": Vector2(-700, 1150), "required": 50},
			{"xz": Vector2(700, 1100), "required": 60},
			{"xz": Vector2(0, -250), "required": 75},     # on the refuel rig
		],
		"uav_patrols": [
			{"xz": Vector2(0, -900), "r": 600.0, "dir": 1.0},
			{"xz": Vector2(0, -900), "r": 1000.0, "dir": -1.0},
		],
		"targets": [
			["REACTOR", Vector2(0, -600)], ["BUNKER", Vector2(-700, -1100)],
			["RADAR", Vector2(650, -1150)], ["DEPOT", Vector2(100, -1450)],
		],
		"turrets": [
			["FLAK", Vector2(-400, -300)], ["LASER", Vector2(400, -350)], ["LASER", Vector2(-1000, -700)],
			["FLAK", Vector2(1000, -800)], ["FLAK", Vector2(0, -1100)], ["LASER", Vector2(-350, -1350)],
			["LASER", Vector2(1100, -1350)], ["FLAK", Vector2(-1200, -1300)],
		],
		"tank_count": 10,
		"tank_field": Rect2(-1300.0, 900.0, 2600.0, 400.0),
		"tank_base": Rect2(-1300.0, 900.0, 2600.0, 400.0),
		"menu_target": Vector2(0, -700),
	},
	# --- 11: GLACIER. A deep U-shaped ice valley with two hanging side valleys.
	{
		"name": "GLACIER", "kind": "TERRAIN", "threat": 3,
		"title": "WHITEOUT",
		"summary": "Fly the ice valley under the guns on its walls.",
		"objective": "Follow the glacier north and destroy the targets in the valley and the side valleys.",
		"gen": {"name": "glacier", "seed": 229, "floor": 120.0, "base": 260.0, "rough": 60.0, "features": [
			{"type": "ridge", "angle": 1.5708, "z": 0.0, "height": -230.0, "width": 380.0},
			{"type": "canyon", "floor": 47.0, "width": 220.0, "bank": 160.0, "points": [
				Vector2(-3400, -1100), Vector2(-1500, -900), Vector2(-700, -700), Vector2(-150, -500)]},
			{"type": "canyon", "floor": 53.0, "width": 220.0, "bank": 160.0, "points": [
				Vector2(3400, -200), Vector2(1500, -300), Vector2(700, -450), Vector2(150, -600)]},
		]},
		"props": {"seed": 233, "pine": 1200, "rock": 1600, "crystal": 700, "shrub": 1200, "treeline": 260.0},
		"stations": [
			{"xz": Vector2(-200, 900), "required": 50},
			{"xz": Vector2(250, 300), "required": 60},
			{"xz": Vector2(0, -400), "required": 75},
		],
		"uav_patrols": [
			{"xz": Vector2(-600, -800), "r": 400.0, "dir": 1.0},
			{"xz": Vector2(600, -700), "r": 400.0, "dir": -1.0},
		],
		"targets": [
			["BUNKER", Vector2(0, -1100)], ["REACTOR", Vector2(-800, -720)],
			["RADAR", Vector2(-900, 300)], ["DEPOT", Vector2(800, -460)],
		],
		"turrets": [
			["FLAK", Vector2(-350, 500)], ["LASER", Vector2(350, 400)], ["FLAK", Vector2(-380, -100)],
			["LASER", Vector2(380, -200)], ["FLAK", Vector2(0, -700)], ["LASER", Vector2(-450, -900)],
			["LASER", Vector2(500, -900)], ["FLAK", Vector2(-1100, -650)], ["FLAK", Vector2(1100, -400)],
			["LASER", Vector2(0, -1350)],
		],
		"tank_field": Rect2(-1300.0, 200.0, 2600.0, 900.0),
		"tank_base": Rect2(-1300.0, -1400.0, 2600.0, 900.0),
		"lanes": [Vector2(0, 700), Vector2(-700, -700), Vector2(700, -450)], "lane_label": "VALLEY",
	},
	# --- 12: DUNES. Rolling sand waves with two lonely mesas: no cover but the troughs.
	{
		"name": "DUNES", "target_mult": 2.4, "kind": "DESERT", "threat": 3,
		"title": "SANDSTORM",
		"summary": "An open dune sea. Hide in the troughs between the crests.",
		"objective": "Cross the dunes and destroy every target. The troughs are your only cover.",
		"gen": {"name": "dunes", "seed": 233, "base": 50.0, "rough": 20.0, "features": [
			{"type": "dunes", "angle": 0.35, "wavelength": 260.0, "amp": 55.0},
			{"type": "mesa", "centre": Vector2(-900, -900), "radius": 180.0, "top": 173.0},
			{"type": "mesa", "centre": Vector2(1000, -300), "radius": 150.0, "top": 157.0},
		]},
		"props": {"seed": 239, "shrub": 2500, "rock": 600, "crystal": 1200, "treeline": 9999.0},
		"targets": [
			["BUNKER", Vector2(-300, -1100)], ["REACTOR", Vector2(500, -1250)], ["RADAR", Vector2(-900, -900)],
			["DEPOT", Vector2(1000, -300)], ["DEPOT", Vector2(0, -600)],
		],
		"turrets": [
			["FLAK", Vector2(-800, 300)], ["LASER", Vector2(-300, 200)], ["FLAK", Vector2(300, 250)],
			["LASER", Vector2(800, 150)], ["FLAK", Vector2(-600, -350)], ["LASER", Vector2(0, -300)],
			["FLAK", Vector2(600, -500)], ["LASER", Vector2(-1100, -600)], ["FLAK", Vector2(200, -900)],
			["LASER", Vector2(-600, -1300)], ["FLAK", Vector2(1200, -900)], ["LASER", Vector2(800, -1200)],
		],
		"tank_count": 26,
		"lanes": [Vector2(-500, 600), Vector2(500, 500)], "lane_label": "TROUGH",
	},
	# --- 13: RIFT. A deep fault slices the map diagonally; two natural bridges cross it.
	{
		"name": "RIFT", "kind": "TERRAIN", "threat": 3,
		"title": "FRACTURE",
		"summary": "A rift splits the land. Cross at the bridges, or dive through the gorge.",
		"objective": "Get across the rift and destroy the base on the far side.",
		"gen": {"name": "rift", "seed": 241, "base": 170.0, "rough": 50.0, "features": [
			{"type": "ridge", "angle": -0.45, "z": -200.0, "height": -240.0, "width": 110.0,
				"passes": [-900.0, 500.0], "pass_width": 120.0, "pass_depth": 0.8},
		]},
		"props": {"seed": 243, "pine": 2000, "broadleaf": 1200, "shrub": 2600, "rock": 1100, "treeline": 300.0},
		"stations": [
			{"xz": Vector2(-600, 900), "required": 50},
			{"xz": Vector2(800, 600), "required": 60},
			{"xz": Vector2(-400, -800), "required": 75},
		],
		"uav_patrols": [
			{"xz": Vector2(-400, -900), "r": 450.0, "dir": 1.0},
			{"xz": Vector2(700, -1100), "r": 420.0, "dir": -1.0},
		],
		"targets": [
			["BUNKER", Vector2(-700, -500)], ["REACTOR", Vector2(500, -1100)],
			["RADAR", Vector2(-200, -1200)], ["DEPOT", Vector2(1100, -1300)],
		],
		"turrets": [
			["FLAK", Vector2(-850, 0)], ["LASER", Vector2(-600, 100)], ["FLAK", Vector2(400, -600)],
			["LASER", Vector2(650, -500)], ["LASER", Vector2(-1300, 200)], ["LASER", Vector2(0, -450)],
			["LASER", Vector2(1200, -1000)], ["FLAK", Vector2(-300, -900)], ["FLAK", Vector2(900, -1000)],
			["LASER", Vector2(100, -1350)],
		],
		"lanes": [Vector2(-897, 212), Vector2(363, -398)], "lane_label": "BRIDGE",
	},
	# --- 14: HARBOUR. A port town on a peninsula; the base spreads from its streets out to sea.
	{
		"name": "HARBOUR", "kind": "URBAN / COAST", "threat": 3,
		"title": "DOCKSIDE",
		"summary": "Fight through a port town, then out over the water to the rig.",
		"objective": "Destroy the targets in the town, on the pier and out on the rig.",
		"gen": {"name": "harbour", "seed": 251, "floor": -50.0, "base": 50.0, "rough": 15.0, "features": [
			{"type": "peak", "centre": Vector2(0, 2600), "radius": 2000.0, "height": 220.0, "sharp": 0.7},
			{"type": "flatten", "centre": Vector2(0, 650), "size": Vector2(3000, 1400), "floor": 8.0, "edge": 150.0},
		]},
		"sea": {"level": 0.0, "wave": 0.9, "speed": 1.0},
		"towns": [
			{"centre": Vector2(0, 750), "size": Vector2(2600, 1000), "block": 100.0, "street": 26.0,
				"height": [10.0, 35.0], "towers": 0.08, "tower_height": [50.0, 90.0], "density": 0.85, "style": "town", "seed": 11},
			{"centre": Vector2(0, 90), "size": Vector2(2400, 220), "block": 90.0, "street": 24.0,
				"height": [10.0, 22.0], "density": 0.8, "style": "industrial", "seed": 12},
		],
		"platforms": [
			{"xz": Vector2(0, -900), "deck": 35.0, "size": 80.0},
			{"xz": Vector2(-800, -250), "deck": 8.0, "size": 60.0, "simple": true},
			{"xz": Vector2(0, -500), "deck": 20.0, "size": 60.0, "simple": true},
			{"xz": Vector2(-500, -700), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(500, -650), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(0, -1300), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(900, -1100), "deck": 22.0, "size": 36.0, "simple": true},
		],
		"props": {"seed": 253, "broadleaf": 1000, "shrub": 1600, "pine": 800, "rock": 300, "treeline": 9999.0},
		"launch": Vector3(0, 0, 1350),
		"stations": [
			{"xz": Vector2(-700, 1100), "required": 50},
			{"xz": Vector2(800, 1000), "required": 60},
			{"xz": Vector2(0, -500), "required": 75},     # on the refuel rig
		],
		"uav_patrols": [
			{"xz": Vector2(0, -600), "r": 500.0, "dir": 1.0},
			{"xz": Vector2(0, 200), "r": 700.0, "dir": -1.0},
		],
		"targets": [
			["REACTOR", Vector2(600, 500)], ["BUNKER", Vector2(-600, 300)],
			["DEPOT", Vector2(-800, -250)], ["RADAR", Vector2(0, -900)],
		],
		"turrets": [
			["LASER", Vector2(-300, 600)], ["FLAK", Vector2(300, 800)], ["LASER", Vector2(900, 300)],
			["FLAK", Vector2(-900, 500)], ["LASER", Vector2(0, 150)], ["FLAK", Vector2(-400, -50)],
			["FLAK", Vector2(-500, -700)], ["LASER", Vector2(500, -650)], ["LASER", Vector2(0, -1300)],
			["FLAK", Vector2(900, -1100)],
		],
		"tank_count": 16,
		"tank_field": Rect2(-1300.0, 300.0, 2600.0, 900.0),
		"tank_base": Rect2(-1300.0, -150.0, 2600.0, 250.0),
		"menu_target": Vector2(0, 0),
	},
	# --- 15: AMPHITHEATRE. Inside out: you launch in the bowl, and the base is up on the rim.
	{
		"name": "AMPHITHEATRE", "kind": "TERRAIN", "threat": 3,
		"title": "ARENA ROCK",
		"summary": "You start at the bottom of a giant bowl. The guns look down from the rim.",
		"objective": "Climb out of the bowl and destroy the targets on its rim.",
		"gen": {"name": "amphitheatre", "seed": 257, "base": 140.0, "features": [
			{"type": "crater", "centre": Vector2(0, 200), "radius": 1000.0, "rim": 280.0, "rim_width": 170.0, "floor": 33.0},
		]},
		"props": {"seed": 259, "broadleaf": 1500, "shrub": 2500, "rock": 1000, "pine": 1000, "treeline": 220.0},
		"launch": Vector3(0, 0, 500),
		"stations": [
			{"xz": Vector2(-500, 500), "required": 50},
			{"xz": Vector2(500, 450), "required": 60},
			{"xz": Vector2(0, -1200), "required": 75},    # outside, beyond the north rim
		],
		"uav_patrols": [
			{"xz": Vector2(0, 200), "r": 1000.0, "dir": 1.0},
			{"xz": Vector2(0, 200), "r": 600.0, "dir": -1.0},
		],
		"targets": [
			["BUNKER", Vector2(-500, -650)], ["REACTOR", Vector2(500, -650)],
			["RADAR", Vector2(0, -800)], ["DEPOT", Vector2(-950, -100)],
		],
		"turrets": [
			["LASER", Vector2(-940, -142)], ["FLAK", Vector2(-643, -566)], ["LASER", Vector2(-342, -740)],
			["LASER", Vector2(342, -740)], ["FLAK", Vector2(643, -566)], ["LASER", Vector2(940, -142)],
			["FLAK", Vector2(1000, 200)], ["FLAK", Vector2(-1000, 200)], ["FLAK", Vector2(0, -200)],
			["LASER", Vector2(600, 900)],
		],
		"tank_count": 16,
		"tank_field": Rect2(-700.0, -500.0, 1400.0, 400.0),
		"tank_base": Rect2(-1300.0, -1400.0, 2600.0, 500.0),
		"lanes": [Vector2(-700, -500), Vector2(700, -500)], "lane_label": "RIM",
		"menu_target": Vector2(0, 0),
	},
	# --- 16: FJORD. A narrow sea inlet between sheer cliffs, guns lining the clifftops.
	{
		"name": "FJORD", "kind": "TERRAIN", "threat": 3,
		"title": "DEEP WATER",
		"summary": "Thread a winding fjord between sheer cliffs. The guns are on top.",
		"objective": "Follow the fjord to its end and destroy the targets along it.",
		"gen": {"name": "fjord", "seed": 263, "floor": 280.0, "base": 160.0, "rough": 60.0, "features": [
			{"type": "canyon", "floor": 13.0, "width": 240.0, "bank": 60.0, "points": [
				Vector2(250, 3400), Vector2(150, 1500), Vector2(-300, 900), Vector2(300, 300), Vector2(-250, -300),
				Vector2(350, -900), Vector2(0, -1500), Vector2(-300, -3400)]},
			{"type": "canyon", "floor": 17.0, "width": 180.0, "bank": 60.0, "points": [
				Vector2(350, -900), Vector2(1300, -1300), Vector2(3400, -1500)]},
		]},
		"props": {"seed": 269, "pine": 3000, "rock": 2000, "shrub": 1500, "treeline": 420.0},
		"launch": Vector3(0, 0, 1300),
		"stations": [
			{"xz": Vector2(-280, 880), "required": 50},
			{"xz": Vector2(300, 280), "required": 60},
			{"xz": Vector2(80, -600), "required": 75},
		],
		"targets": [
			["BUNKER", Vector2(-250, -300)], ["REACTOR", Vector2(0, -1450)],
			["DEPOT", Vector2(900, -1150)], ["RADAR", Vector2(-900, -900)],
		],
		"turrets": [
			["LASER", Vector2(-500, 950)], ["LASER", Vector2(550, 350)], ["FLAK", Vector2(100, 900)],
			["LASER", Vector2(-550, -250)], ["FLAK", Vector2(250, -150)], ["LASER", Vector2(650, -850)],
			["FLAK", Vector2(-150, -1000)], ["LASER", Vector2(-350, -1400)], ["FLAK", Vector2(1300, -1050)],
			["LASER", Vector2(600, -1400)],
		],
		"lanes": [Vector2(-300, 900), Vector2(300, 300), Vector2(350, -900)], "lane_label": "FJORD",
	},
	# --- 17: SERPENT. Two snaking ridges, each with passes at the bends.
	{
		"name": "SERPENT", "kind": "TERRAIN", "threat": 3,
		"title": "SIDEWINDER",
		"summary": "Two serpentine ridges. The passes hide in the bends.",
		"objective": "Find the passes through both ridges and destroy the base behind them.",
		"gen": {"name": "serpent", "seed": 271, "base": 160.0, "features": [
			{"type": "ridge", "z": -100.0, "height": 200.0, "width": 160.0, "curve": 450.0, "curve_freq": 0.0035,
				"passes": [-1100.0, 200.0, 1300.0], "pass_width": 110.0},
			{"type": "ridge", "z": -900.0, "height": 180.0, "width": 150.0, "curve": 350.0, "curve_freq": 0.004,
				"passes": [-500.0, 800.0], "pass_width": 110.0},
		]},
		"props": {"seed": 277, "pine": 2400, "broadleaf": 1600, "shrub": 2600, "rock": 800, "treeline": 300.0},
		"stations": [
			{"xz": Vector2(-650, 800), "required": 50},
			{"xz": Vector2(700, 700), "required": 60},
			{"xz": Vector2(0, -430), "required": 75},     # between the two ridges
		],
		"targets": [
			["BUNKER", Vector2(-700, -700)], ["REACTOR", Vector2(600, -1300)],
			["RADAR", Vector2(-1200, -1300)], ["DEPOT", Vector2(100, -600)],
		],
		"turrets": [
			["FLAK", Vector2(-1000, 120)], ["LASER", Vector2(-1250, 260)], ["FLAK", Vector2(300, 130)],
			["LASER", Vector2(80, 250)], ["FLAK", Vector2(1200, -600)], ["LASER", Vector2(1400, -480)],
			["LASER", Vector2(-400, -1150)], ["FLAK", Vector2(900, -850)], ["LASER", Vector2(0, -1350)],
			["FLAK", Vector2(-800, -900)],
		],
		"lanes": [Vector2(-1100, 192), Vector2(200, 190), Vector2(1300, -544), Vector2(-500, -1218), Vector2(800, -920)],
		"lane_label": "PASS",
	},
	# --- 18: INDUSTRIAL. A refinery and factory sprawl between two slag heaps.
	{
		"name": "INDUSTRIAL", "target_mult": 2.4, "kind": "URBAN / INDUSTRIAL", "threat": 3,
		"title": "SLAG HEAP",
		"summary": "A factory district: long sheds, storage tanks and chimneys.",
		"objective": "Destroy every target in the industrial zone. Mind the chimneys.",
		"gen": {"name": "industrial", "seed": 281, "base": 120.0, "rough": 30.0, "features": [
			{"type": "flatten", "centre": Vector2(0, -600), "size": Vector2(2100, 1300), "edge": 300.0},
			{"type": "peak", "centre": Vector2(-900, 200), "radius": 220.0, "height": 90.0, "sharp": 2.0},
			{"type": "peak", "centre": Vector2(800, 100), "radius": 200.0, "height": 80.0, "sharp": 2.0},
		]},
		"towns": [{"centre": Vector2(0, -600), "size": Vector2(2000, 1200), "block": 150.0, "street": 34.0,
			"height": [12.0, 28.0], "density": 0.8, "style": "industrial", "seed": 13}],
		"props": {"seed": 283, "shrub": 2000, "broadleaf": 500, "rock": 600, "pine": 400, "treeline": 300.0},
		"targets": [
			["REACTOR", Vector2(0, -700)], ["DEPOT", Vector2(-600, -400)], ["DEPOT", Vector2(600, -900)],
			["BUNKER", Vector2(-400, -1100)], ["RADAR", Vector2(800, -400)],
		],
		"turrets": [
			["FLAK", Vector2(-800, -300)], ["LASER", Vector2(-300, -300)], ["FLAK", Vector2(300, -450)],
			["LASER", Vector2(800, -700)], ["FLAK", Vector2(-700, -900)], ["LASER", Vector2(0, -1000)],
			["FLAK", Vector2(500, -1200)], ["LASER", Vector2(-1000, -1200)], ["LASER", Vector2(0, -400)],
			["FLAK", Vector2(-200, -800)], ["FLAK", Vector2(-500, 300)], ["LASER", Vector2(500, 350)],
		],
		"tank_base": Rect2(-1300.0, -1400.0, 2600.0, 1100.0),
		"lanes": [Vector2(-300, -100), Vector2(300, -100)], "lane_label": "GATE",
	},
	# --- 19: BOMBARDMENT. Three overlapping craters, each with a breach.
	{
		"name": "BOMBARDMENT", "kind": "TERRAIN", "threat": 3,
		"title": "CROSSFIRE",
		"summary": "Three craters, three breaches. The rims cover each other.",
		"objective": "Breach the craters and destroy the targets in the bowls.",
		"gen": {"name": "bombardment", "seed": 283, "base": 110.0, "features": [
			{"type": "crater", "centre": Vector2(-600, -700), "radius": 500.0, "rim": 160.0, "rim_width": 110.0, "floor": 23.0, "breaches": [80.0]},
			{"type": "crater", "centre": Vector2(650, -900), "radius": 420.0, "rim": 140.0, "rim_width": 100.0, "floor": 27.0, "breaches": [110.0]},
			{"type": "crater", "centre": Vector2(0, 100), "radius": 350.0, "rim": 120.0, "rim_width": 90.0, "floor": 33.0, "breaches": [90.0, 270.0]},
		]},
		"props": {"seed": 287, "pine": 1500, "shrub": 2500, "rock": 1500, "broadleaf": 800, "treeline": 250.0},
		"stations": [
			{"xz": Vector2(-650, 800), "required": 50},
			{"xz": Vector2(700, 700), "required": 60},
			{"xz": Vector2(250, -350), "required": 75},   # between the craters
		],
		"targets": [
			["REACTOR", Vector2(-600, -700)], ["BUNKER", Vector2(650, -900)],
			["RADAR", Vector2(0, 100)], ["DEPOT", Vector2(-50, -1300)],
		],
		"turrets": [
			["LASER", Vector2(-1100, -700)], ["FLAK", Vector2(-600, -1200)], ["LASER", Vector2(-250, -350)],
			["FLAK", Vector2(1070, -900)], ["LASER", Vector2(650, -1320)], ["FLAK", Vector2(300, -650)],
			["LASER", Vector2(-350, 100)], ["FLAK", Vector2(350, 100)], ["LASER", Vector2(0, -1100)],
			["FLAK", Vector2(-1200, -1200)],
		],
		"lanes": [Vector2(-513, -208), Vector2(506, -505), Vector2(0, 450)], "lane_label": "BREACH",
	},
	# --- 20: CITADEL. A fortress mesa ringed by a moat, crossed by three causeways.
	{
		"name": "CITADEL", "kind": "TERRAIN", "threat": 3,
		"title": "THE MOAT",
		"summary": "A fortress rock behind a deep moat. Three causeways cross it.",
		"objective": "Cross the moat and destroy the citadel's targets.",
		"gen": {"name": "citadel", "seed": 293, "base": 120.0, "features": [
			{"type": "crater", "centre": Vector2(0, -700), "radius": 600.0, "rim": -110.0, "rim_width": 90.0,
				"bowl": false, "breaches": [90.0, 210.0, 330.0], "breach_width": 120.0},
			{"type": "mesa", "centre": Vector2(0, -700), "radius": 380.0, "top": 233.0, "edge": 50.0},
		]},
		"props": {"seed": 297, "pine": 2000, "broadleaf": 1500, "shrub": 2500, "rock": 700, "treeline": 260.0},
		"uav_patrols": [
			{"xz": Vector2(0, -700), "r": 500.0, "dir": 1.0},
			{"xz": Vector2(0, -700), "r": 900.0, "dir": -1.0},
		],
		"targets": [
			["REACTOR", Vector2(0, -700)], ["BUNKER", Vector2(-180, -850)],
			["RADAR", Vector2(200, -600)], ["DEPOT", Vector2(300, -1380)],
		],
		"turrets": [
			["LASER", Vector2(-300, -500)], ["LASER", Vector2(300, -900)], ["FLAK", Vector2(0, -350)],
			["FLAK", Vector2(-320, -900)], ["FLAK", Vector2(-800, -200)], ["FLAK", Vector2(800, -200)],
			["LASER", Vector2(-900, -1100)], ["LASER", Vector2(900, -1100)], ["FLAK", Vector2(0, -1250)],
			["LASER", Vector2(0, 250)],
		],
		"lanes": [Vector2(0, -100), Vector2(-520, -1000), Vector2(520, -1000)], "lane_label": "CAUSEWAY",
		"menu_target": Vector2(0, -700),
	},
	# --- 21: ARCHIPELAGO. Islands scattered across a shallow sea, and one rig.
	{
		"name": "ARCHIPELAGO", "kind": "ISLANDS", "threat": 3,
		"title": "LOW TIDE",
		"summary": "Island-hop across a shallow sea. Guns on every rock.",
		"objective": "Destroy the targets on the islands and the rig.",
		"gen": {"name": "archipelago", "seed": 307, "floor": -40.0, "base": 60.0, "rough": 30.0, "features": [
			{"type": "peak", "centre": Vector2(0, 1350), "radius": 420.0, "height": 100.0, "summit": 200.0},
			{"type": "peak", "centre": Vector2(-700, -900), "radius": 320.0, "height": 200.0},
			{"type": "peak", "centre": Vector2(500, -1100), "radius": 280.0, "height": 170.0, "summit": 120.0},
			{"type": "peak", "centre": Vector2(900, -400), "radius": 300.0, "height": 180.0},
			{"type": "peak", "centre": Vector2(-300, -400), "radius": 220.0, "height": 150.0, "summit": 80.0},
			{"type": "peak", "centre": Vector2(-1100, 200), "radius": 280.0, "height": 170.0},
			{"type": "peak", "centre": Vector2(400, 300), "radius": 250.0, "height": 160.0},
			{"type": "peak", "centre": Vector2(-500, 800), "radius": 220.0, "height": 140.0},
			{"type": "peak", "centre": Vector2(1100, 900), "radius": 300.0, "height": 170.0},
			{"type": "peak", "centre": Vector2(-2300, -1500), "radius": 600.0, "height": 260.0},
			{"type": "peak", "centre": Vector2(2200, -1000), "radius": 550.0, "height": 240.0},
			{"type": "peak", "centre": Vector2(-2000, 1700), "radius": 450.0, "height": 200.0},
			{"type": "peak", "centre": Vector2(2400, 2000), "radius": 520.0, "height": 230.0},
		]},
		"sea": {"level": 0.0, "wave": 1.1, "speed": 1.0},
		"platforms": [
			{"xz": Vector2(0, -1300), "deck": 30.0, "size": 70.0},
			{"xz": Vector2(-200, -1150), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(-200, 600), "deck": 18.0, "size": 60.0, "simple": true},   # refuel rig
		],
		"props": {"seed": 311, "shrub": 1500, "broadleaf": 700, "rock": 500, "pine": 300, "treeline": 9999.0},
		"stations": [
			{"xz": Vector2(-150, 1250), "required": 50},
			{"xz": Vector2(-200, 600), "required": 60},    # on the refuel rig
			{"xz": Vector2(-260, -360), "required": 75},
		],
		"targets": [
			["BUNKER", Vector2(-700, -900)], ["REACTOR", Vector2(500, -1100)],
			["RADAR", Vector2(900, -400)], ["DEPOT", Vector2(0, -1300)],
		],
		"turrets": [
			["LASER", Vector2(-1100, 200)], ["FLAK", Vector2(400, 300)], ["FLAK", Vector2(-350, -450)],
			["LASER", Vector2(-550, 830)], ["LASER", Vector2(1100, 900)], ["FLAK", Vector2(-650, -750)],
			["LASER", Vector2(600, -1000)], ["FLAK", Vector2(950, -250)], ["LASER", Vector2(-800, -1050)],
			["LASER", Vector2(-200, -1150)],
		],
		"tank_count": 10,
		"tank_field": Rect2(-1300.0, -1400.0, 2600.0, 2600.0),
		"tank_base": Rect2(-1300.0, -1400.0, 2600.0, 1400.0),
		"lanes": [Vector2(0, 600), Vector2(-300, 0), Vector2(700, -100)], "lane_label": "CHANNEL",
	},

	# --- 22-29: TOUGH ---------------------------------------------------------------------------

	# --- 22: SPIRES. A forest of rock needles, snipers on the tips.
	{
		"name": "SPIRES", "target_mult": 2.6, "kind": "TERRAIN", "threat": 4, "spares_mult": 0.85,
		"title": "NEEDLES",
		"summary": "A forest of rock needles with lasers on the tips. Fly low, fly tight.",
		"objective": "Weave through the spires and destroy every target at their feet.",
		"gen": {"name": "spires", "seed": 313, "base": 110.0, "rough": 40.0, "features": [
			{"type": "peak", "centre": Vector2(-900, 600), "radius": 150.0, "height": 330.0, "sharp": 3.0},
			{"type": "peak", "centre": Vector2(-300, 750), "radius": 130.0, "height": 280.0, "sharp": 3.0},
			{"type": "peak", "centre": Vector2(450, 650), "radius": 160.0, "height": 360.0, "sharp": 3.0},
			{"type": "peak", "centre": Vector2(1000, 500), "radius": 140.0, "height": 300.0, "sharp": 3.0},
			{"type": "peak", "centre": Vector2(-1100, -100), "radius": 170.0, "height": 420.0, "sharp": 3.0},
			{"type": "peak", "centre": Vector2(-500, 0), "radius": 140.0, "height": 300.0, "sharp": 3.0},
			{"type": "peak", "centre": Vector2(100, -150), "radius": 150.0, "height": 380.0, "sharp": 3.0},
			{"type": "peak", "centre": Vector2(700, -50), "radius": 150.0, "height": 340.0, "sharp": 3.0},
			{"type": "peak", "centre": Vector2(1200, -300), "radius": 140.0, "height": 300.0, "sharp": 3.0},
			{"type": "peak", "centre": Vector2(-800, -600), "radius": 160.0, "height": 400.0, "sharp": 3.0},
			{"type": "peak", "centre": Vector2(-150, -700), "radius": 150.0, "height": 350.0, "sharp": 3.0},
			{"type": "peak", "centre": Vector2(500, -650), "radius": 170.0, "height": 420.0, "sharp": 3.0},
			{"type": "peak", "centre": Vector2(1000, -900), "radius": 150.0, "height": 360.0, "sharp": 3.0},
			{"type": "peak", "centre": Vector2(-1200, -1100), "radius": 160.0, "height": 380.0, "sharp": 3.0},
			{"type": "peak", "centre": Vector2(-400, -1250), "radius": 150.0, "height": 330.0, "sharp": 3.0},
			{"type": "peak", "centre": Vector2(300, -1350), "radius": 160.0, "height": 400.0, "sharp": 3.0},
			{"type": "peak", "centre": Vector2(-2200, -600), "radius": 220.0, "height": 450.0, "sharp": 3.0},
			{"type": "peak", "centre": Vector2(2100, -200), "radius": 200.0, "height": 420.0, "sharp": 3.0},
			{"type": "peak", "centre": Vector2(-2000, 1100), "radius": 200.0, "height": 380.0, "sharp": 3.0},
			{"type": "peak", "centre": Vector2(2300, 1200), "radius": 220.0, "height": 400.0, "sharp": 3.0},
			{"type": "peak", "centre": Vector2(0, -2300), "radius": 230.0, "height": 460.0, "sharp": 3.0},
			{"type": "peak", "centre": Vector2(-1700, -2000), "radius": 200.0, "height": 420.0, "sharp": 3.0},
			{"type": "peak", "centre": Vector2(1800, -2100), "radius": 210.0, "height": 440.0, "sharp": 3.0},
		]},
		"props": {"seed": 317, "pine": 1800, "rock": 1600, "shrub": 2000, "crystal": 300, "treeline": 250.0},
		"stations": [
			{"xz": Vector2(-650, 900), "required": 55},
			{"xz": Vector2(700, 900), "required": 65},
			{"xz": Vector2(-450, -300), "required": 80},
		],
		"uav_patrols": [
			{"xz": Vector2(-450, -900), "r": 420.0, "dir": 1.0},
			{"xz": Vector2(550, -900), "r": 420.0, "dir": -1.0},
			{"xz": Vector2(0, -300), "r": 600.0, "dir": 1.0},
		],
		"targets": [
			["BUNKER", Vector2(-450, -950)], ["REACTOR", Vector2(750, -1150)], ["RADAR", Vector2(-850, -350)],
			["DEPOT", Vector2(250, -400)], ["DEPOT", Vector2(-100, 300)],
		],
		"turrets": [
			["LASER", Vector2(-1100, -100)], ["LASER", Vector2(500, -650)], ["LASER", Vector2(300, -1350)],
			["LASER", Vector2(450, 650)], ["LASER", Vector2(-800, -600)], ["LASER", Vector2(1000, -900)],
			["FLAK", Vector2(-700, 250)], ["FLAK", Vector2(300, 100)], ["FLAK", Vector2(-300, -400)],
			["FLAK", Vector2(900, -600)], ["FLAK", Vector2(-700, -1000)], ["FLAK", Vector2(0, -1050)],
		],
		"tank_count": 22,
		"lanes": [Vector2(-600, 450), Vector2(150, 400), Vector2(750, 250)], "lane_label": "GAP",
	},
	# --- 23: SUMMIT. One great massif; the whole base sits on its flat top.
	{
		"name": "SUMMIT", "target_mult": 2.6, "kind": "TERRAIN", "threat": 4, "spares_mult": 0.85,
		"title": "KING OF THE HILL",
		"summary": "Take the mountain. Everything worth hitting is on the summit.",
		"objective": "Fight up the massif and destroy the targets on the summit and at its feet.",
		"gen": {"name": "summit", "seed": 331, "base": 150.0, "features": [
			{"type": "peak", "centre": Vector2(0, -500), "radius": 1600.0, "height": 420.0, "sharp": 1.1, "summit": 300.0},
			{"type": "ridge", "angle": 0.6, "z": -413.0, "height": 150.0, "width": 120.0},
			{"type": "ridge", "angle": -0.6, "z": -413.0, "height": 150.0, "width": 120.0},
		]},
		"props": {"seed": 337, "pine": 2600, "broadleaf": 600, "shrub": 2000, "rock": 1200, "treeline": 450.0},
		"stations": [
			{"xz": Vector2(-900, 900), "required": 55},
			{"xz": Vector2(900, 900), "required": 65},
			{"xz": Vector2(0, -150), "required": 80},
		],
		"uav_patrols": [
			{"xz": Vector2(0, -500), "r": 700.0, "dir": 1.0},
			{"xz": Vector2(0, -500), "r": 1100.0, "dir": -1.0},
			{"xz": Vector2(0, -500), "r": 350.0, "dir": 1.0},
		],
		"targets": [
			["REACTOR", Vector2(0, -500)], ["RADAR", Vector2(-180, -620)], ["BUNKER", Vector2(180, -380)],
			["DEPOT", Vector2(-900, 200)], ["DEPOT", Vector2(900, 100)],
		],
		"turrets": [
			["FLAK", Vector2(520, -200)], ["LASER", Vector2(0, 100)], ["FLAK", Vector2(-520, -200)],
			["LASER", Vector2(-520, -800)], ["FLAK", Vector2(0, -1100)], ["LASER", Vector2(520, -800)],
			["LASER", Vector2(250, -550)], ["FLAK", Vector2(-250, -450)], ["FLAK", Vector2(-500, 700)],
			["LASER", Vector2(500, 700)], ["LASER", Vector2(-900, -500)], ["LASER", Vector2(900, -500)],
		],
		"lanes": [Vector2(-500, 100), Vector2(500, 100)], "lane_label": "SPUR",
		"menu_target": Vector2(0, -500),
	},
	# --- 24: SKY FORTRESS. A huge mesa with a gorge cut into it: the only way up is through.
	{
		"name": "SKY FORTRESS", "target_mult": 3.0, "kind": "TERRAIN", "threat": 4, "spares_mult": 0.85,
		"title": "SKY FORTRESS",
		"summary": "A fortress on a giant tabletop. Two gorges lead up; both are guarded.",
		"objective": "Get up onto the fortress mesa and destroy every target on top.",
		"gen": {"name": "skyfortress", "seed": 347, "base": 100.0, "rough": 40.0, "features": [
			{"type": "mesa", "centre": Vector2(0, -900), "radius": 650.0, "top": 387.0, "edge": 80.0},
			{"type": "canyon", "floor": 117.0, "width": 150.0, "bank": 120.0, "points": [
				Vector2(0, 1200), Vector2(0, -250), Vector2(-200, -700)]},
			{"type": "canyon", "floor": 153.0, "width": 130.0, "bank": 110.0, "points": [
				Vector2(1500, -600), Vector2(500, -800)]},
		]},
		"props": {"seed": 349, "broadleaf": 1500, "shrub": 2500, "pine": 1500, "rock": 800, "treeline": 300.0},
		"stations": [
			{"xz": Vector2(-700, 900), "required": 55},
			{"xz": Vector2(700, 800), "required": 65},
			{"xz": Vector2(-100, -500), "required": 80},   # in the gorge, inside the fortress
		],
		"uav_patrols": [
			{"xz": Vector2(0, -900), "r": 500.0, "dir": 1.0},
			{"xz": Vector2(0, -900), "r": 800.0, "dir": -1.0},
		],
		"targets": [
			["REACTOR", Vector2(300, -1100)], ["BUNKER", Vector2(-350, -1150)],
			["RADAR", Vector2(0, -1400)], ["DEPOT", Vector2(250, -650)],
		],
		"turrets": [
			["LASER", Vector2(-550, -650)], ["LASER", Vector2(550, -550)], ["FLAK", Vector2(-450, -1300)],
			["FLAK", Vector2(400, -1300)], ["LASER", Vector2(170, -1380)], ["FLAK", Vector2(-150, -450)],
			["LASER", Vector2(150, -500)], ["FLAK", Vector2(-800, 300)], ["FLAK", Vector2(800, 300)],
			["LASER", Vector2(0, 400)], ["LASER", Vector2(900, -700)], ["FLAK", Vector2(-200, -900)],
		],
		"lanes": [Vector2(0, -250), Vector2(500, -800)], "lane_label": "GORGE",
		"menu_target": Vector2(0, -900),
	},
	# --- 25: LABYRINTH. A maze of narrow canyons cut into a high plateau.
	{
		"name": "LABYRINTH", "target_mult": 3.0, "kind": "TERRAIN", "threat": 4, "spares_mult": 0.8,
		"title": "MAZE RUNNER",
		"summary": "A maze of narrow canyons. Rim guns at every junction.",
		"objective": "Navigate the canyon maze and destroy the targets at its dead ends.",
		"gen": {"name": "labyrinth", "seed": 353, "floor": 200.0, "base": 120.0, "rough": 50.0, "features": [
			{"type": "canyon", "floor": 37.0, "width": 160.0, "bank": 80.0, "points": [
				Vector2(0, 3400), Vector2(0, 1100), Vector2(-600, 700), Vector2(-600, 0), Vector2(-1100, -400),
				Vector2(-1100, -1500), Vector2(-1100, -3400)]},
			{"type": "canyon", "floor": 43.0, "width": 160.0, "bank": 80.0, "points": [
				Vector2(-600, 700), Vector2(200, 300), Vector2(200, -300), Vector2(800, -700), Vector2(800, -3400)]},
			{"type": "canyon", "floor": 41.0, "width": 150.0, "bank": 80.0, "points": [Vector2(-600, 0), Vector2(200, -300)]},
			{"type": "canyon", "floor": 47.0, "width": 150.0, "bank": 80.0, "points": [
				Vector2(800, -700), Vector2(-200, -1000), Vector2(-1100, -1000)]},
			{"type": "canyon", "floor": 39.0, "width": 150.0, "bank": 80.0, "points": [
				Vector2(200, 300), Vector2(1200, 500), Vector2(3400, 300)]},
		]},
		"props": {"seed": 359, "rock": 2500, "shrub": 3000, "crystal": 600, "pine": 400, "treeline": 330.0},
		"stations": [
			{"xz": Vector2(300, 1000), "required": 55},
			{"xz": Vector2(-600, 350), "required": 65},
			{"xz": Vector2(500, -450), "required": 80},
		],
		"uav_patrols": [
			{"xz": Vector2(-450, -1000), "r": 420.0, "dir": 1.0},
			{"xz": Vector2(550, -1000), "r": 420.0, "dir": -1.0},
			{"xz": Vector2(0, 0), "r": 700.0, "dir": 1.0},
		],
		"targets": [
			["BUNKER", Vector2(-1100, -1000)], ["REACTOR", Vector2(800, -1200)],
			["RADAR", Vector2(-200, -1000)], ["DEPOT", Vector2(1200, 500)],
		],
		"turrets": [
			["LASER", Vector2(-500, 1050)], ["FLAK", Vector2(-800, 350)], ["LASER", Vector2(400, 0)],
			["FLAK", Vector2(-850, -300)], ["LASER", Vector2(1050, -500)], ["FLAK", Vector2(600, -300)],
			["LASER", Vector2(-400, -1200)], ["FLAK", Vector2(-1350, -700)], ["LASER", Vector2(1000, 250)],
			["FLAK", Vector2(100, -850)], ["LASER", Vector2(-850, -1250)], ["FLAK", Vector2(600, -1100)],
		],
		"lanes": [Vector2(-600, 700), Vector2(200, 300), Vector2(800, -700)], "lane_label": "JUNCTION",
	},
	# --- 26: VOLCANO. A great cone with a caldera; lava gorges are the way in.
	{
		"name": "VOLCANO", "target_mult": 3.0, "kind": "TERRAIN", "threat": 4, "spares_mult": 0.8,
		"title": "CALDERA",
		"summary": "The reactor sits in a volcano's caldera. The gorges are the only cover up.",
		"objective": "Climb the volcano through the gorges and destroy the caldera base.",
		"gen": {"name": "volcano", "seed": 367, "base": 120.0, "rough": 40.0, "features": [
			{"type": "peak", "centre": Vector2(0, -500), "radius": 1300.0, "height": 430.0, "sharp": 1.4},
			{"type": "crater", "centre": Vector2(0, -500), "radius": 280.0, "rim": 45.0, "rim_width": 90.0,
				"floor": 357.0, "breaches": [90.0], "breach_width": 120.0},
			{"type": "canyon", "floor": 87.0, "width": 140.0, "bank": 150.0, "points": [
				Vector2(-3400, 1500), Vector2(-1500, 600), Vector2(-700, 100), Vector2(-250, -300)]},
			{"type": "canyon", "floor": 93.0, "width": 140.0, "bank": 150.0, "points": [
				Vector2(3400, 1200), Vector2(1500, 400), Vector2(650, 0), Vector2(250, -250)]},
		]},
		"props": {"seed": 373, "pine": 1400, "shrub": 2000, "rock": 2200, "crystal": 400, "treeline": 300.0},
		"stations": [
			{"xz": Vector2(-900, 900), "required": 55},
			{"xz": Vector2(900, 800), "required": 65},
			{"xz": Vector2(0, -150), "required": 80},     # at the caldera breach
		],
		"uav_patrols": [
			{"xz": Vector2(0, -500), "r": 550.0, "dir": 1.0},
			{"xz": Vector2(0, -500), "r": 950.0, "dir": -1.0},
			{"xz": Vector2(0, -500), "r": 300.0, "dir": 1.0},
		],
		"targets": [
			["REACTOR", Vector2(0, -500)], ["BUNKER", Vector2(-500, -1100)],
			["RADAR", Vector2(600, -900)], ["DEPOT", Vector2(-700, 100)],
		],
		"turrets": [
			["FLAK", Vector2(-110, -110)], ["LASER", Vector2(-280, -700)], ["LASER", Vector2(280, -700)],
			["FLAK", Vector2(-900, -300)], ["FLAK", Vector2(900, -300)], ["LASER", Vector2(-400, 200)],
			["LASER", Vector2(450, 150)], ["FLAK", Vector2(0, -1200)], ["LASER", Vector2(-1100, -900)],
			["FLAK", Vector2(1000, -1000)], ["LASER", Vector2(-600, -500)], ["FLAK", Vector2(600, -600)],
		],
		"lanes": [Vector2(-700, 100), Vector2(650, 0), Vector2(0, -230)], "lane_label": "GORGE",
		"menu_target": Vector2(0, -500),
	},
	# --- 27: SALT FLATS. Dead flat, nowhere to hide, and everything is watching.
	{
		"name": "SALT FLATS", "target_mult": 3.0, "kind": "DESERT", "threat": 5, "spares_mult": 0.7,
		"title": "WHITE NOISE",
		"summary": "A flat white pan with no cover at all. Speed is the only armour.",
		"objective": "Cross the open flats and destroy every target. There is nowhere to hide.",
		"gen": {"name": "saltflats", "seed": 379, "base": 18.0, "rough": 8.0, "features": [
			{"type": "basin", "centre": Vector2(0, 0), "radius": 3000.0, "floor": 13.0, "edge": 2000.0},
			{"type": "peak", "centre": Vector2(-2600, -1800), "radius": 900.0, "height": 300.0},
			{"type": "peak", "centre": Vector2(2500, -1500), "radius": 800.0, "height": 260.0},
			{"type": "peak", "centre": Vector2(0, -2700), "radius": 1000.0, "height": 320.0},
		]},
		"props": {"seed": 383, "crystal": 800, "rock": 300, "shrub": 400, "treeline": 9999.0},
		"stations": [
			{"xz": Vector2(-650, 800), "required": 60},
			{"xz": Vector2(700, 700), "required": 70},
			{"xz": Vector2(-200, -550), "required": 85},
		],
		"uav_patrols": [
			{"xz": Vector2(-450, -1000), "r": 420.0, "dir": 1.0},
			{"xz": Vector2(550, -1000), "r": 420.0, "dir": -1.0},
			{"xz": Vector2(0, -300), "r": 800.0, "dir": 1.0},
		],
		"targets": [
			["BUNKER", Vector2(-500, -1100)], ["REACTOR", Vector2(500, -1200)],
			["RADAR", Vector2(0, -800)], ["DEPOT", Vector2(-1000, -600)],
		],
		"turrets": [
			["FLAK", Vector2(-1000, 0)], ["LASER", Vector2(-500, -100)], ["FLAK", Vector2(0, 0)],
			["LASER", Vector2(500, -100)], ["FLAK", Vector2(1000, 0)], ["LASER", Vector2(-800, -500)],
			["FLAK", Vector2(-200, -450)], ["LASER", Vector2(300, -500)], ["FLAK", Vector2(900, -600)],
			["LASER", Vector2(-1200, -1100)], ["FLAK", Vector2(-50, -1300)], ["LASER", Vector2(1100, -1100)],
		],
		"tank_count": 30,
	},
	# --- 28: DOWNTOWN. The edge of a city: suburbs, then a wall of towers. The hardest urban run.
	{
		"name": "DOWNTOWN", "target_mult": 2.5, "kind": "URBAN", "threat": 5, "spares_mult": 0.75,
		"title": "GLASS CANYON",
		"summary": "Through the suburbs and into a canyon of towers. Rooftop guns everywhere.",
		"objective": "Fight into the city centre and destroy every target among the towers.",
		"gen": {"name": "downtown", "seed": 389, "base": 120.0, "rough": 30.0, "features": [
			{"type": "flatten", "centre": Vector2(0, -100), "size": Vector2(2900, 2700), "edge": 300.0},
		]},
		"towns": [
			{"centre": Vector2(0, -650), "size": Vector2(2400, 1500), "block": 120.0, "street": 32.0,
				"height": [25.0, 60.0], "towers": 0.35, "tower_height": [90.0, 190.0], "density": 0.92, "style": "city", "seed": 21},
			{"centre": Vector2(0, 550), "size": Vector2(2400, 700), "block": 100.0, "street": 26.0,
				"height": [8.0, 18.0], "density": 0.6, "style": "town", "seed": 22},
		],
		"props": {"seed": 391, "broadleaf": 600, "shrub": 800, "pine": 300, "treeline": 300.0},
		"stations": [
			{"xz": Vector2(-700, 900), "required": 55},
			{"xz": Vector2(700, 850), "required": 65},
			{"xz": Vector2(0, -150), "required": 80},
		],
		"uav_patrols": [
			{"xz": Vector2(-500, -800), "r": 450.0, "dir": 1.0},
			{"xz": Vector2(500, -900), "r": 450.0, "dir": -1.0},
			{"xz": Vector2(0, -1100), "r": 700.0, "dir": 1.0},
		],
		"targets": [
			["BUNKER", Vector2(-500, -900)], ["REACTOR", Vector2(400, -1200)], ["RADAR", Vector2(900, -500)],
			["DEPOT", Vector2(-900, -300)], ["DEPOT", Vector2(200, -500)], ["RADAR", Vector2(-200, -1350)],
		],
		"turrets": [
			["LASER", Vector2(-700, -700)], ["LASER", Vector2(-300, -500)], ["LASER", Vector2(100, -800)],
			["LASER", Vector2(500, -700)], ["LASER", Vector2(800, -1000)], ["LASER", Vector2(-100, -1100)],
			["LASER", Vector2(-600, -1200)], ["LASER", Vector2(300, -1400)], ["FLAK", Vector2(-900, -900)],
			["FLAK", Vector2(-400, -300)], ["FLAK", Vector2(0, -650)], ["FLAK", Vector2(600, -400)],
			["FLAK", Vector2(1000, -1300)], ["FLAK", Vector2(-1100, -1300)], ["FLAK", Vector2(-400, 300)],
			["LASER", Vector2(400, 250)],
		],
		"tank_count": 24,
		"tank_field": Rect2(-1300.0, 300.0, 2600.0, 700.0),
		"tank_base": Rect2(-1300.0, -1400.0, 2600.0, 1100.0),
		"lanes": [Vector2(-500, 0), Vector2(500, 0)], "lane_label": "AVENUE",
	},
	# --- 29: DEEP SEA. Open ocean, no land at all: launch from a pad, six rigs, gun barges everywhere.
	{
		"name": "DEEP SEA", "target_mult": 2.5, "kind": "OFFSHORE", "threat": 5, "spares_mult": 0.65,
		"title": "ABYSS",
		"summary": "Open ocean. Launch from a pad and take a rig field ringed by gun platforms.",
		"objective": "Destroy every rig target. No land, no cover, and the sea is solid.",
		"gen": {"name": "deepsea", "seed": 397, "floor": -90.0, "base": 30.0, "rough": 10.0},
		"sea": {"level": 0.0, "wave": 1.6, "speed": 1.2},
		"platforms": [
			{"xz": Vector2(0, 1300), "deck": 24.0, "size": 130.0, "simple": true},     # launch pad
			{"xz": Vector2(-900, -400), "deck": 40.0, "size": 85.0, "yaw": 0.3},
			{"xz": Vector2(900, -500), "deck": 38.0, "size": 85.0, "yaw": -0.5},
			{"xz": Vector2(-400, -1200), "deck": 42.0, "size": 80.0},
			{"xz": Vector2(500, -1350), "deck": 36.0, "size": 80.0, "yaw": 0.8},
			{"xz": Vector2(0, -800), "deck": 45.0, "size": 95.0},
			{"xz": Vector2(-1200, -1300), "deck": 34.0, "size": 80.0, "yaw": -0.2},
			{"xz": Vector2(-600, 700), "deck": 18.0, "size": 60.0, "simple": true},
			{"xz": Vector2(650, 650), "deck": 18.0, "size": 60.0, "simple": true},
			{"xz": Vector2(0, -250), "deck": 18.0, "size": 60.0, "simple": true},
			{"xz": Vector2(-500, 300), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(500, 250), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(-1100, 0), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(1100, -100), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(-350, -500), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(400, -600), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(-1300, -800), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(1300, -900), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(-700, -1450), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(950, -1300), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(0, -1400), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(-200, -1000), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(600, -1000), "deck": 22.0, "size": 36.0, "simple": true},
			{"xz": Vector2(-900, -1000), "deck": 22.0, "size": 36.0, "simple": true},
		],
		"props": {"seed": 1},
		"stations": [
			{"xz": Vector2(-600, 700), "required": 55},
			{"xz": Vector2(650, 650), "required": 65},
			{"xz": Vector2(0, -250), "required": 80},
		],
		"uav_patrols": [
			{"xz": Vector2(0, -700), "r": 600.0, "dir": 1.0},
			{"xz": Vector2(0, -700), "r": 1000.0, "dir": -1.0},
			{"xz": Vector2(0, -1100), "r": 400.0, "dir": 1.0},
		],
		"targets": [
			["REACTOR", Vector2(-900, -400)], ["BUNKER", Vector2(900, -500)], ["RADAR", Vector2(-400, -1200)],
			["DEPOT", Vector2(500, -1350)], ["BUNKER", Vector2(0, -800)], ["RADAR", Vector2(-1200, -1300)],
		],
		"turrets": [
			["FLAK", Vector2(-500, 300)], ["LASER", Vector2(500, 250)], ["LASER", Vector2(-1100, 0)],
			["FLAK", Vector2(1100, -100)], ["FLAK", Vector2(-350, -500)], ["LASER", Vector2(400, -600)],
			["LASER", Vector2(-1300, -800)], ["FLAK", Vector2(1300, -900)], ["FLAK", Vector2(-700, -1450)],
			["LASER", Vector2(950, -1300)], ["LASER", Vector2(0, -1400)], ["FLAK", Vector2(-200, -1000)],
			["FLAK", Vector2(600, -1000)], ["LASER", Vector2(-900, -1000)],
		],
		"tank_count": 0,
		"menu_target": Vector2(0, -600),
	},
]

## Course `i` ready to build: a deep copy of LIST[i] with its layout spread out (SPREAD, or the
## course's own "spread"). Pass `spread` to override it (training uses 1.0: its dummy field is
## laid out around the unspread launch pad).
static func course(i: int, spread: float = -1.0) -> Dictionary:
	var src: Dictionary = LIST[clampi(i, 0, LIST.size() - 1)]
	var s: float = spread if spread > 0.0 else float(src.get("spread", SPREAD))
	var lv: Dictionary = src.duplicate(true)
	for key: String in DEFAULTS:
		if not lv.has(key):
			var v: Variant = DEFAULTS[key]
			lv[key] = v.duplicate(true) if (v is Array or v is Dictionary) else v
	lv["spread"] = s
	# towns: the site moves and grows, but blocks and buildings keep real-world sizes
	for town: Dictionary in lv.get("towns", []):
		town["centre"] = (town["centre"] as Vector2) * s
		town["size"] = (town["size"] as Vector2) * s
	for pf: Dictionary in lv.get("platforms", []):
		pf["xz"] = (pf["xz"] as Vector2) * s
	var l: Vector3 = lv["launch"]
	lv["launch"] = Vector3(l.x * s, l.y, l.z * s)
	for st: Dictionary in lv["stations"]:
		st["xz"] = (st["xz"] as Vector2) * s
	for u: Dictionary in lv["uav_patrols"]:
		u["xz"] = (u["xz"] as Vector2) * s
		u["r"] = float(u["r"]) * s
	for key: String in ["targets", "turrets"]:
		for d: Array in lv[key]:
			d[1] = (d[1] as Vector2) * s
	for key: String in ["tank_field", "tank_base"]:
		var r: Rect2 = lv[key]
		lv[key] = Rect2(r.position * s, r.size * s)
	var lanes: Array = []
	for v: Vector2 in lv["lanes"]:
		lanes.append(v * s)
	lv["lanes"] = lanes
	if lv.has("menu_target"):
		lv["menu_target"] = (lv["menu_target"] as Vector2) * s
	for f: Dictionary in lv["gen"].get("features", []):
		_spread_feature(f, s)
	return lv


static func _spread_feature(f: Dictionary, s: float) -> void:
	for key: String in f:
		var v: Variant = f[key]
		if key in FEATURE_LENGTHS:
			f[key] = float(v) * s
		elif key in FEATURE_FREQS:
			f[key] = float(v) / s
		elif key == "centre" or key == "size":
			f[key] = (v as Vector2) * s
		elif key == "points":
			var pts: Array = []
			for pt: Vector2 in v:
				pts.append(pt * s)
			f[key] = pts
		elif key == "passes" or key == "gullies":
			var xs: Array = []
			for x: float in v:
				xs.append(x * s)
			f[key] = xs

## Every course carries at least twice its authored targets ("target_mult", default TARGET_MULT).
## The extras are companions placed around the authored ones, in turn, by the course seed: on
## usable ground, clear of the launch, stations, guns and each other. One that lands at sea gets
## a rig of its own. Call after the terrain (and its sea level) is built and before structures,
## so towns leave room around them. Mutates lv: "targets" and "platforms".
static func add_extra_targets(lv: Dictionary, terrain: Terrain) -> void:
	var base: Array = lv["targets"]
	if base.is_empty():
		return
	var want := int(round(base.size() * float(lv.get("target_mult", TARGET_MULT))))
	var rng := RandomNumberGenerator.new()
	rng.seed = int(lv["gen"].get("seed", 1)) * 7919 + 13
	var placed: Array = base.duplicate(true)
	var lim := terrain.play_half - EXTRA_EDGE
	var l: Vector3 = lv["launch"]
	var launch := Vector2(l.x, l.z)
	var platforms: Array = lv.get("platforms", [])
	var parent := 0
	var tries := 0
	var guard := 0
	while placed.size() < want and guard < want * 80:
		guard += 1
		tries += 1
		if tries > 30:   # this parent's surroundings are full: move on to the next
			tries = 0
			parent += 1
		var origin: Vector2 = base[parent % base.size()][1]
		var ang := rng.randf() * TAU
		var p := origin + Vector2(cos(ang), sin(ang)) * rng.randf_range(EXTRA_NEAR, EXTRA_FAR)
		if absf(p.x) > lim or absf(p.y) > lim or p.distance_to(launch) < EXTRA_LAUNCH_CLEAR:
			continue
		if _crowded(p, placed, lv):
			continue
		var at_sea := terrain.has_sea() and terrain.ground_at(p.x, p.y) < terrain.sea_level + 2.0
		if not at_sea and terrain.slope_at(p.x, p.y) > EXTRA_MAX_SLOPE:
			continue
		placed.append([EXTRA_KINDS[rng.randi() % EXTRA_KINDS.size()], p])
		if at_sea:
			platforms.append({"xz": p, "deck": rng.randf_range(30.0, 42.0), "size": 70.0, "yaw": rng.randf_range(-0.6, 0.6)})
		tries = 0
		parent += 1
	lv["targets"] = placed
	lv["platforms"] = platforms


static func _crowded(p: Vector2, placed: Array, lv: Dictionary) -> bool:
	for d: Array in placed:
		if p.distance_to(d[1]) < EXTRA_GAP:
			return true
	for sd: Dictionary in lv["stations"]:
		if p.distance_to(sd["xz"]) < EXTRA_STATION_GAP:
			return true
	for d: Array in lv["turrets"]:
		if p.distance_to(d[1]) < EXTRA_TURRET_GAP:
			return true
	for pf: Dictionary in lv.get("platforms", []):
		if p.distance_to(pf["xz"]) < EXTRA_TURRET_GAP + float(pf.get("size", 60.0)):
			return true
	return false
