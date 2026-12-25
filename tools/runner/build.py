#!/usr/bin/env python3
"""Sculpt the runner and write assets/runner/runner.json + runner.bin.

The character is modelled the way a sculptor blocks out a figure rather than
assembled from parts: every garment is one signed-distance field made of
volumes blended smoothly into each other (shoulders flow into sleeves, limbs
taper, the shorts wrap the hips), polygonised with marching cubes, simplified,
and given exact smooth normals taken from the field. Skin weights come from
which volume "owns" each point of the surface, so the mesh bends where the
shapes blend. Fine linework (quilting seams, laces, the face, trims) is not
modelled at all: each vertex carries a few smooth coordinates and the game's
character shader draws those lines crisply at any distance.

Run from the repository root:

    pip install numpy scipy scikit-image fast-simplification
    python3 tools/runner/build.py             # all of him
    python3 tools/runner/build.py head hair   # just these garments (any runner's)

Coordinates are the game's: meters, y up, the runner facing -z.
"""

import json
import math
import multiprocessing as mp
import os
import struct
import sys
import time

import numpy as np
from skimage.measure import marching_cubes
import fast_simplification

OUT = os.path.join(os.path.dirname(__file__), '..', '..', 'assets', 'runner')

# --------------------------------------------------------------------------------
# field helpers (p is an (N, 3) array)
# --------------------------------------------------------------------------------


def V(*a):
    return np.array(a, dtype=np.float64)


def dot(a, b):
    return (a * b).sum(-1)


def norm(a):
    return np.sqrt(dot(a, a))


def clamp(x, a, b):
    return np.minimum(np.maximum(x, a), b)


def smooth(e0, e1, x):
    t = clamp((x - e0) / (e1 - e0), 0.0, 1.0)
    return t * t * (3 - 2 * t)


def smin(a, b, k):
    h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0)
    return b + (a - b) * h - k * h * (1 - h)


def smax(a, b, k):
    return -smin(-a, -b, k)


def rot_x(t):
    c, s = math.cos(t), math.sin(t)
    return np.array([[1, 0, 0], [0, c, -s], [0, s, c]])


def rot_y(t):
    c, s = math.cos(t), math.sin(t)
    return np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]])


def rot_z(t):
    c, s = math.cos(t), math.sin(t)
    return np.array([[c, -s, 0], [s, c, 0], [0, 0, 1]])


# --- cloth -----------------------------------------------------------------------
# Folds sculpted into a garment, so the light finds them (and costs the game
# nothing): pipes, the regular folds of cloth hanging from a gather or pushed
# up over a cuff, and creases, the irregular ones where it is pulled or
# slack. Both give 0 at the crest of a fold and 1 down in its valley, the
# crests broad and round and the valleys narrow, the way cloth folds: add
# them, scaled, to a field.


def vnoise(p, seed=0):
    """Smooth value noise over points (n, 3), one cell per unit: 0..1."""
    i = np.floor(p).astype(np.int64)
    f = p - i
    f = f * f * f * (f * (6 * f - 15) + 10)
    out = np.zeros(len(p))
    P = (73856093, 19349663, 83492791)
    K = [(i[:, a] * P[a], (i[:, a] + 1) * P[a]) for a in range(3)]
    W = [(1 - f[:, a], f[:, a]) for a in range(3)]
    s = seed * 2654435761 + 12345
    for x in (0, 1):
        for y in (0, 1):
            hxy, wxy = K[0][x] ^ K[1][y] ^ s, W[0][x] * W[1][y]
            for z in (0, 1):
                h = hxy ^ K[2][z]
                h = (h ^ (h >> 13)) * 1274126177 & 0xFFFFFFFF
                h = (h ^ (h >> 16)) & 0xFFFF
                out += wxy * W[2][z] * h
    return out / 65535.0


def pipes(x, sharp=0.35):
    """Regular folds, one per unit of x."""
    s = np.abs(np.sin(math.pi * x))
    return 1 - np.minimum(np.sqrt(s * s + 0.004) / (1 - 0.6 * sharp), 1.0) ** (1 - 0.45 * sharp)


def creases(p, freq, seed=0, width=0.42, lean=0.35):
    """Irregular folds: valleys wandering over the cloth. freq: cells per
    metre along each axis (low along the way the folds run); lean: how far
    they slant as they go."""
    q = np.stack([p[:, 0] + lean * p[:, 1], p[:, 1], p[:, 2] + 0.6 * lean * p[:, 1]], 1) * np.asarray(freq, float)
    q = q + 0.55 * np.stack([vnoise(q * 0.7 + 7.3, seed + 1), vnoise(q * 0.7 - 3.1, seed + 2), vnoise(q * 0.7 + 1.9, seed + 3)], 1)
    v = np.abs(2 * vnoise(q, seed) - 1)
    v = np.maximum(1 - np.sqrt(v * v + 0.0016) / width, 0)
    return v * v * (3 - 2 * v)


class Prim:
    """A volume: a field function and the box it lives in (outside the box,
    plus a margin, it reports 'far' without being evaluated)."""

    def __init__(self, fn, lo, hi):
        self.fn = fn
        self.lo = np.asarray(lo, float)
        self.hi = np.asarray(hi, float)

    def __call__(self, p, margin=0.06):
        inside = np.all((p > self.lo - margin) & (p < self.hi + margin), axis=1)
        out = np.full(len(p), 1.0)
        if inside.any():
            out[inside] = self.fn(p[inside])
        return out


def ellipsoid(c, r, R=None):
    c, r = V(*c), V(*r)

    def fn(p):
        q = p - c
        if R is not None:
            q = q @ R
        k0 = norm(q / r)
        k1 = norm(q / (r * r))
        return k0 * (k0 - 1) / np.maximum(k1, 1e-12)

    m = r.max()
    return Prim(fn, c - m, c + m)


def round_cone(a, b, r1, r2):
    """Inigo Quilez's exact round cone: a capsule whose radius runs r1 -> r2."""
    a, b = V(*a), V(*b)
    ba = b - a
    l2 = ba @ ba
    rr = r1 - r2
    a2 = l2 - rr * rr
    il2 = 1.0 / l2

    def fn(p):
        pa = p - a
        y = pa @ ba
        z = y - l2
        xv = pa * l2 - np.outer(y, ba)
        x2 = dot(xv, xv)
        y2 = y * y * l2
        z2 = z * z * l2
        k = np.sign(rr) * rr * rr * x2
        d1 = np.sqrt(x2 + z2) * il2 - r2
        d2 = np.sqrt(x2 + y2) * il2 - r1
        d3 = (np.sqrt(np.maximum(x2 * a2 * il2, 0)) + y * rr) * il2 - r1
        return np.where(np.sign(z) * a2 * z2 > k, d1, np.where(np.sign(y) * a2 * y2 < k, d2, d3))

    m = max(r1, r2)
    return Prim(fn, np.minimum(a, b) - m, np.maximum(a, b) + m)


def stroke(pts, radii):
    """A tapering tube through points (a brush stroke): a chain of round cones."""
    parts = [round_cone(pts[i], pts[i + 1], radii[i], radii[i + 1]) for i in range(len(pts) - 1)]
    lo = np.min([q.lo for q in parts], axis=0)
    hi = np.max([q.hi for q in parts], axis=0)

    def fn(p):
        return np.min([q.fn(p) for q in parts], axis=0)

    q = Prim(fn, lo, hi)
    q.pts, q.radii = np.array(pts, float), radii
    return q


def curve(pts, n, extra=None):
    """n points along a smooth curve through pts (and, eased along with them,
    any numbers given for each of them)."""
    from scipy.interpolate import CubicSpline, PchipInterpolator

    pts = np.array(pts, float)
    t = np.concatenate([[0], np.cumsum(norm(np.diff(pts, axis=0)))])
    T = np.linspace(0, t[-1], n)
    out = CubicSpline(t, pts)(T)
    return out if extra is None else (out, PchipInterpolator(t, np.array(extra, float))(T))


def ribbon(pts, radii, ups, flat):
    """A stroke pressed flat: radii its half widths, ups which way it is thin
    at each point (along that it is only flat of its width deep)."""
    pts, radii, ups = np.array(pts, float), np.array(radii, float), np.array(ups, float)
    segs = []
    for i in range(len(pts) - 1):
        L = max(np.linalg.norm(pts[i + 1] - pts[i]), 1e-9)
        ax = (pts[i + 1] - pts[i]) / L
        up = ups[i] + ups[i + 1]
        up = up - ax * (up @ ax)
        segs.append((pts[i], ax, L, up / max(np.linalg.norm(up), 1e-9), radii[i], radii[i + 1]))
    m = radii.max()

    def fn(p):
        out = np.full(len(p), 9.0)
        for a, ax, L, up, r0, r1 in segs:
            q = p - a
            t = np.clip(q @ ax / L, 0, 1)
            w = q - (t * L)[:, None] * ax
            h = w @ up
            d = np.sqrt(np.maximum((w * w).sum(-1) - h * h, 0) + (h / flat) ** 2) - (r0 + (r1 - r0) * t)
            out = np.minimum(out, d)
        return out * flat

    q = Prim(fn, pts.min(0) - m, pts.max(0) + m)
    q.pts, q.radii, q.ups = pts, list(radii), ups
    return q


def limb(stations, lean=(0, 0)):
    """A leg turned as one piece from its stations - (y, radius, x, z), top or
    bottom first: one smooth curve all the way down, with no swelling where
    two cones would be blended together. lean: how much wider than round it
    is across and front to back (shares of its radius)."""
    from scipy.interpolate import PchipInterpolator

    T = np.array(sorted(stations), float)
    y0, y1 = T[0, 0], T[-1, 0]
    R, X, Z = (PchipInterpolator(T[:, 0], T[:, k]) for k in (1, 2, 3))
    dR = R.derivative()

    def fn(p):
        y = np.clip(p[:, 1], y0, y1)
        r = R(y)
        rho = np.sqrt(((p[:, 0] - X(y)) / (1 + lean[0])) ** 2 + ((p[:, 2] - Z(y)) / (1 + lean[1])) ** 2 + (p[:, 1] - y) ** 2)
        return (rho - r) / np.sqrt(1 + dR(y) ** 2)

    m = T[:, 1].max() * 1.3
    return Prim(fn, (T[:, 2].min() - m, y0 - m, T[:, 3].min() - m), (T[:, 2].max() + m, y1 + m, T[:, 3].max() + m))


def round_box(c, half, r, R=None):
    c, half = V(*c), V(*half)

    def fn(p):
        q = p - c
        if R is not None:
            q = q @ R
        q = np.abs(q) - (half - r)
        return norm(np.maximum(q, 0)) + np.minimum(q.max(-1), 0) - r

    m = norm(half[None])[0]
    return Prim(fn, c - m, c + m)


def smin_prim(a, b, k):
    """Two volumes blended into one (owning what they make as one)."""
    return Prim(lambda p: smin(a.fn(p), b.fn(p), k), np.minimum(a.lo, b.lo), np.maximum(a.hi, b.hi))


def tilted_torus(c, R, r, sz, slope):
    """torus_y tipped about x so that its plane rises by slope per metre of +z."""
    c = V(*c)
    Rm = rot_x(-math.atan(slope))

    def fn(p):
        q = (p - c) @ Rm
        rho = np.sqrt(q[:, 0] ** 2 + (q[:, 2] / sz) ** 2)
        return np.sqrt((rho - R) ** 2 + q[:, 1] ** 2) - r

    m = R + r
    return Prim(fn, c - V(m, m, m), c + V(m, m, m))


def torus_y(c, R, r, sz=1.0):
    """A ring around the vertical axis through c (z squashed by sz)."""
    c = V(*c)

    def fn(p):
        q = p - c
        rho = np.sqrt(q[:, 0] ** 2 + (q[:, 2] / sz) ** 2)
        return np.sqrt((rho - R) ** 2 + q[:, 1] ** 2) - r

    m = R + r
    return Prim(fn, c - V(m, r, m), c + V(m, r, m))


# --------------------------------------------------------------------------------
# rig: the game's skeleton, re-proportioned to the reference (about 5.5 heads
# tall, 1.58 m to the top of the hair). The arms are bound abducted so the
# puffy sleeves are modelled clear of the jacket; the game's poses set absolute
# rotations, so the bind angle never shows in motion.
# --------------------------------------------------------------------------------

HIP_Y = 0.74
HIP_JOINT = (0.085, 0.705)
THIGH = 0.23
SHIN = 0.36
TOE = (0.07, 0.11)  # foot bone -> ball of the foot (down, forward)
CHEST_Y = 1.0
SHOULDER = (0.165, 1.165)
UPPER_ARM = 0.21
FOREARM = 0.19
ARM_REST = 0.5
# The head and hair are sculpted in their own space and placed scaled, seated
# low on a short neck inside the jacket's stand-up collar: about six heads
# tall, the head broad enough to hold its own against the padded shoulders.
HEAD_S = 0.92
HEAD_PIV = V(0, 1.3, 0)  # sculpt space
HEAD_AT = V(0, 1.316, 0)  # where that point sits on the body


def to_head(p):
    return (p - HEAD_AT) / HEAD_S + HEAD_PIV


def from_head(q):
    return (q - HEAD_PIV) * HEAD_S + HEAD_AT


HEAD_Y = float(from_head(V(0, 1.295, 0))[1])
SIDES = [(-1, 'L'), (1, 'R')]

# --------------------------------------------------------------------------------
# the stretch: a tall bruiser. Everything above is sculpted to the reference's
# proportions (about 1.57 m); the figure is then drawn out tall - his legs a
# quarter longer, his torso (and the arms that hang beside it) a sixth
# longer - while his boots and his head keep their sculpted size, so he
# stands about 1.73 m with a smaller head for his frame. It is a smooth
# remap of height alone (bind space y -> W(y)): every garment's field is read
# through its inverse, so the surfaces stretch without losing a line of the
# sculpt; the skeleton and every rig constant the game reads are carried
# through it too. Widths are untouched.
# --------------------------------------------------------------------------------

STRETCH = dict(
    legs=1.24,  # how much longer the legs grow...
    torso=1.15,  # ...and the torso and arms
    boots=0.27,  # nothing below the tops of the boots stretches...
    bootsRamp=0.06,  # ...easing in over this much
    hips=0.67,  # where the legs' stretch hands over to the torso's
    hipsRamp=0.1,
    neck=1.17,  # nothing above the base of the neck stretches (the head
    neckRamp=0.08,  # rides up on it unchanged)
)


def _stretch_rate(y):
    S = STRETCH
    on = smooth(S['boots'], S['boots'] + S['bootsRamp'], y) * (1 - smooth(S['neck'], S['neck'] + S['neckRamp'], y))
    k = S['legs'] + (S['torso'] - S['legs']) * smooth(S['hips'] - S['hipsRamp'] / 2, S['hips'] + S['hipsRamp'] / 2, y)
    return 1 + (k - 1) * on


_SY = np.linspace(-0.2, 2.4, 5201)
_SR = _stretch_rate(_SY)
_SW = _SY[0] + np.concatenate([[0.0], np.cumsum(0.5 * (_SR[1:] + _SR[:-1]) * np.diff(_SY))])


def stretch_y(y):
    return np.interp(y, _SY, _SW)


def unstretch_y(y):
    return np.interp(y, _SW, _SY)


def stretch_p(p):
    q = np.array(p, dtype=np.float64, copy=True)
    q[..., 1] = stretch_y(q[..., 1])
    return q


def unstretch_p(p):
    q = np.array(p, dtype=np.float64, copy=True)
    q[..., 1] = unstretch_y(q[..., 1])
    return q


def sy(y):
    """A sculpt height, stretched (a plain float)."""
    return float(stretch_y(y))


def stretched(g):
    """Draw a garment out tall: its field, the volumes that own it, its detail
    coordinates and materials are all read where the point came from."""
    f, owners, det, mats = g.field, g.owners, g.details, g.mats
    g.field = lambda p: f(unstretch_p(p))
    g.owners = [((lambda p, o=o: o(unstretch_p(p))), (lambda p, w=w: w(unstretch_p(p)))) for o, w in owners]
    if det:
        g.details = lambda p, n, own: det(unstretch_p(p), n, own)
    if mats:
        g.mats = lambda p, n, own: mats(unstretch_p(p), n, own)
    g.lo, g.hi = g.lo.copy(), g.hi.copy()
    g.lo[1], g.hi[1] = sy(g.lo[1]), sy(g.hi[1])
    return g


def stretch_rig():
    """Carry the skeleton through the stretch: every joint moves to its
    stretched height; the arms, hanging slantwise through the stretched
    torso, come out longer and a little steeper."""
    old = {b['name']: b['world'][:3, 3].copy() for b in BONES}
    new = {n: stretch_p(w) for n, w in old.items()}
    for b in BONES:
        n, par = b['name'], b['parent']
        if n.startswith('arm'):
            s = -1 if n.endswith('L') else 1
            S, E = new[n], new['fore' + n[3:]]
            b['q'] = quat_axis((0, 0, 1), s * math.atan2(abs(E[0] - S[0]), S[1] - E[1]))
        if par is None:
            b['p'] = [float(x) for x in new[n]]
        elif par.startswith('arm') or par.startswith('fore'):
            b['p'] = [0.0, -float(np.linalg.norm(new[n] - new[par])), 0.0]
        else:
            b['p'] = [float(x) for x in new[n] - new[par]]
    return new


def refresh_world():
    """Work every bone's bind matrix out again from its local position and
    turn (after stretch_rig has moved them), so what's added after the
    stretch - his fingers - is laid out on the skeleton as it now is."""
    for b in BONES:
        x, y, z, w = b['q']
        R = np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)], [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)], [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]])
        M = np.eye(4)
        M[:3, :3] = R
        M[:3, 3] = b['p']
        b['world'] = BONES[IDX[b['parent']]]['world'] @ M if b['parent'] else M


def stretch_colliders(cs):
    out = []
    for c in cs:
        c = dict(c)
        if c['kind'] == 'ell':
            k = float(_stretch_rate(c['c'][1]))
            c['c'] = [round(float(x), 5) for x in stretch_p(c['c'])]
            c['r'] = [c['r'][0], round(c['r'][1] * k, 5), c['r'][2]]
        else:
            c['a'] = [round(float(x), 5) for x in stretch_p(c['a'])]
            c['b'] = [round(float(x), 5) for x in stretch_p(c['b'])]
        out.append(c)
    return out

# The cape is simulated in the game (src/game/outfit.js); all that is sculpted
# of it here is what sits still at the neck: a soft gathered roll round the
# base of the neck that the cloth hangs from (closed at the throat by a little
# clasp) and the hood, lying bunched on the upper back over the cloth.
# The roll is a ring tipped up toward the back (rise per metre of +z).
COLLAR = dict(c=(0.0, 1.228, 0.006), R=0.074, r=0.019, sz=0.95, slope=0.22, gathers=7)
HOOD = dict(top=1.238, mid=1.19, tip=1.1, half=0.112, puff=0.03, inner=0.02)


POUCH = (-0.19, 0.745, 0.03)
POUCH_LID = (-0.036, -0.03, 0.0)

# clumps of hair on springs (pivots inside the skull)
HAIR_C = from_head(V(0, 1.44, 0.01))
HAIR_BONES = {'hairF': V(0, 0.55, -0.83), 'hairT': V(0, 1, 0.1), 'hairB': V(0, 0.2, 0.98)}

BONES = []  # dicts: name, parent, p (local), q (local quaternion xyzw), world matrix
IDX = {}


def quat_axis(axis, angle):
    s = math.sin(angle / 2)
    return [axis[0] * s, axis[1] * s, axis[2] * s, math.cos(angle / 2)]


def bone(name, parent, p, axis=(0, 0, 1), angle=0.0):
    R = {(1, 0, 0): rot_x, (0, 1, 0): rot_y, (0, 0, 1): rot_z}[tuple(axis)](angle)
    M = np.eye(4)
    M[:3, :3] = R
    M[:3, 3] = p
    W = BONES[IDX[parent]]['world'] @ M if parent else M
    IDX[name] = len(BONES)
    BONES.append(dict(name=name, parent=parent, p=list(map(float, p)), q=quat_axis(axis, angle), world=W))
    return name


def world_pos(name):
    return BONES[IDX[name]]['world'][:3, 3].copy()


def build_rig():
    bone('body', None, (0, 0, 0))
    bone('hips', 'body', (0, HIP_Y, 0))
    bone('spine', 'hips', (0, 0.08, 0))
    bone('chest', 'spine', (0, CHEST_Y - HIP_Y - 0.08, 0))
    bone('neck', 'chest', (0, 0.235, 0))
    bone('head', 'neck', (0, HEAD_Y - CHEST_Y - 0.235, 0))
    for name, d in HAIR_BONES.items():
        piv = HAIR_C + d / np.linalg.norm(d) * 0.07 * HEAD_S
        bone(name, 'head', piv - V(0, HEAD_Y, 0))
    for s, L in SIDES:
        bone('clav' + L, 'chest', (s * 0.05, SHOULDER[1] - CHEST_Y, 0))
        bone('arm' + L, 'clav' + L, (s * (SHOULDER[0] - 0.05), 0, 0), (0, 0, 1), s * ARM_REST)
        bone('fore' + L, 'arm' + L, (0, -UPPER_ARM, 0))
        bone('hand' + L, 'fore' + L, (0, -FOREARM, 0))
        bone('thigh' + L, 'hips', (s * HIP_JOINT[0], HIP_JOINT[1] - HIP_Y, 0))
        bone('shin' + L, 'thigh' + L, (0, -THIGH, 0))
        bone('foot' + L, 'shin' + L, (0, -SHIN, 0))
        bone('toe' + L, 'foot' + L, (0, -TOE[0], -TOE[1]))  # the ball of the boot
    bone('sim', None, (0, 0, 0))
    bone('pouch', 'sim', POUCH)
    bone('pouchLid', 'pouch', POUCH_LID)


# --------------------------------------------------------------------------------
# skin weights: each volume says which bones move it; a vertex takes its
# weights from the volumes that own it (by how close each surface is)
# --------------------------------------------------------------------------------


def rigid(b):
    return lambda p: [(IDX[b], np.ones(len(p)))]


def along(coord, ctrl):
    """Blend through bones by a coordinate: ctrl = [(t, bone), ...] ascending."""

    def fn(p):
        t = coord(p)
        out = []
        n = len(ctrl)
        w = [np.zeros(len(p)) for _ in ctrl]
        w[0] = np.where(t <= ctrl[0][0], 1.0, 0.0)
        w[-1] = w[-1] + np.where(t > ctrl[-1][0], 1.0, 0.0)
        for i in range(n - 1):
            t0, t1 = ctrl[i][0], ctrl[i + 1][0]
            inside = (t > t0) & (t <= t1)
            u = smooth(t0, t1, t) if t1 > t0 else np.ones(len(p))
            w[i] = w[i] + np.where(inside, 1 - u, 0.0)
            w[i + 1] = w[i + 1] + np.where(inside, u, 0.0)
        for (t, b), wi in zip(ctrl, w):
            out.append((IDX[b], wi))
        return out

    return fn


def by_y(ctrl):
    return along(lambda p: p[:, 1], ctrl)


def by_axis(a, d, ctrl):
    a, d = V(*a), V(*d)
    return along(lambda p: (p - a) @ d, ctrl)


# --------------------------------------------------------------------------------
# garments
# --------------------------------------------------------------------------------

MAT = dict(face=1, hair=2, jacket=3, tee=4, shorts=5, leg=6, boot=7, hand=8, hood=9, cape=10, pouch=11, brass=12)


class Garment:
    """One continuous surface: a field, the volumes that own (and weight) it,
    the box and voxel size it is sampled at, and a triangle budget."""

    def __init__(self, name, mat, h, lo, hi, field, owners, target, tau=0.012, outline=1.0, details=None, mats=None):
        self.name, self.mat, self.h = name, mat, h
        self.lo, self.hi = np.asarray(lo, float), np.asarray(hi, float)
        self.field, self.owners, self.target = field, owners, target
        self.tau, self.outline, self.details, self.mats = tau, outline, details, mats


def arm_frame(s):
    d = V(s * math.sin(ARM_REST), -math.cos(ARM_REST), 0)
    S = V(s * SHOULDER[0], SHOULDER[1], 0)
    E = S + UPPER_ARM * d
    W = E + FOREARM * d
    out = V(s * math.cos(ARM_REST), math.sin(ARM_REST), 0)
    return S, E, W, d, out


def seams(c, first, pitch, count, depth=0.0085, w=0.0075, puff=0.007):
    """Quilting: stitched grooves at first + i * pitch, the down between them
    puffed out into fat rolls."""
    k = np.clip(np.round((c - first) / pitch), 0, count - 1)
    x = c - (first + k * pitch)
    roll = np.sqrt(np.abs(np.sin(math.pi * np.clip(x / pitch, -0.5, 0.5))) + 1e-4)
    return depth * np.exp(-((x / w) ** 2)) - puff * (roll - 0.4)


def puckers(p, c, first, pitch, count, depth=0.0035):
    """The little creases running out of a quilting seam, where the cloth is
    gathered into its stitches."""
    k = np.clip(np.round((c - first) / pitch), 0, count - 1)
    x = np.abs(c - (first + k * pitch))
    return depth * creases(p, (44, 10, 44), 9, 0.5, 0.2) * smooth(0.034, 0.006, x)


def in_head(prim):
    """A volume sculpted in head space, placed on the body."""
    return Prim(lambda p: HEAD_S * prim.fn(to_head(p)), from_head(prim.lo), from_head(prim.hi))


def head_garment(g):
    """Place a garment sculpted in head space: its field, owners and box move
    with the head; its detail coordinates stay in head space (the face is
    drawn there)."""
    f = g.field
    g.field = lambda p: HEAD_S * f(to_head(p))
    g.owners = [(in_head(q), w) for q, w in g.owners]
    g.lo, g.hi = from_head(g.lo), from_head(g.hi)
    g.details = lambda p, n, own: np.concatenate([to_head(p), np.zeros((len(p), 1))], 1)
    return g


class HeadSpace:
    """A head sculpted in a space of its own and set on the body at another
    size: the point piv there sits at `at` on the body, everything round it
    scaled. (The wayfarer's own is to_head and its like, above.)"""

    def __init__(self, scale, piv, at):
        self.scale, self.piv, self.at = scale, V(*piv), V(*at)

    def to(self, p):
        """The body's space to the head's."""
        return (np.asarray(p, float) - self.at) / self.scale + self.piv

    def place(self, q):
        """...and back: where a point sculpted on the head sits on the body."""
        return (np.asarray(q, float) - self.piv) * self.scale + self.at

    def garment(self, g):
        """Set a garment sculpted in head space on the body: its field, owners
        and box are carried with the head (the owners' bones are still asked
        for by where they are on the body); its detail coordinates stay in
        head space, as sculpted."""
        f, det, k = g.field, g.details, self.scale
        small = lambda q: Prim(lambda p: k * q.fn(self.to(p)), self.place(q.lo), self.place(q.hi))
        g.field = lambda p: k * f(self.to(p))
        g.owners = [(small(q), w) for q, w in g.owners]
        g.lo, g.hi = self.place(g.lo), self.place(g.hi)
        g.details = lambda p, n, own: det(self.to(p), n, own)
        return g


def head_prims():
    # a young face: broad and round through the cheeks, a soft jaw that
    # tucks under into the neck, a small rounded chin
    cran = ellipsoid((0, 1.44, 0.012), (0.111, 0.112, 0.108))
    face = ellipsoid((0, 1.376, -0.028), (0.095, 0.08, 0.084))
    cheeks = [ellipsoid((s * 0.053, 1.35, -0.046), (0.049, 0.043, 0.042)) for s, _ in SIDES]
    chin = ellipsoid((0, 1.312, -0.055), (0.033, 0.023, 0.028))
    jaw = ellipsoid((0, 1.341, -0.014), (0.078, 0.046, 0.068))
    return cran, face, cheeks, chin, jaw


def skull(p):
    """The head without ears, nose and neck: what the hair is laid over."""
    cran, face, cheeks, chin, jaw = head_prims()
    d = smin(cran(p), face(p), 0.045)
    for c in cheeks:
        d = smin(d, c(p), 0.035)
    d = smin(d, jaw(p), 0.04)
    return smin(d, chin(p), 0.03)


def g_head():
    cran, face, cheeks, chin, jaw = head_prims()
    # (a short straight bridge, a round tip)
    nose = stroke([(0, 1.392, -0.1), (0, 1.372, -0.1135), (0, 1.3665, -0.1165)], [0.008, 0.0095, 0.0118])
    ears = [ellipsoid((s * 0.12, 1.392, 0.012), (0.0155, 0.034, 0.024), rot_y(s * 0.5) @ rot_x(-0.12)) for s, _ in SIDES]
    dish = [ellipsoid((s * 0.131, 1.394, 0.002), (0.0095, 0.022, 0.0135), rot_y(s * 0.5) @ rot_x(-0.12)) for s, _ in SIDES]
    # short and sturdy, rising out of the collar and flowing up under the jaw
    neck = round_cone(to_head(V(0, 1.17, 0.016)), (0, 1.35, 0.014), 0.047 / HEAD_S, 0.045 / HEAD_S)

    def field(p):
        d = skull(p)
        d = smin(d, nose(p), 0.012)
        for e in ears:
            d = smin(d, e(p), 0.008)
        for e in dish:
            d = smax(d, -e(p), 0.005)
        return smin(d, neck(p), 0.03)

    head = rigid('head')
    owners = [(cran, head), (face, head), (chin, head), (jaw, head), (nose, head)] + [(c, head) for c in cheeks] + [(e, head) for e in ears]
    owners.append((neck, by_y([(1.215, 'chest'), (1.258, 'neck'), (1.305, 'head')])))
    return head_garment(Garment('head', MAT['face'], 0.0025, (-0.15, 1.0, -0.15), (0.15, 1.59, 0.14), field, owners, 3200, outline=0.55))


def hair_angle(p):
    return np.abs(np.arctan2(p[:, 0], -(p[:, 2] - 0.01)))


def hairline(p):
    # by angle around the head (0 = front, pi/2 = above the ear, pi = nape):
    # forehead, temples, a short sideburn in front of the ear, over the ear, nape
    th = hair_angle(p)
    return np.interp(th, [0, 0.5, 0.9, 1.08, 1.22, 1.36, 1.5, 1.8, 2.1, 2.6, math.pi],
                     [1.478, 1.47, 1.452, 1.425, 1.385, 1.392, 1.44, 1.415, 1.36, 1.33, 1.318])


CRAN = ((0, 1.44, 0.012), (0.111, 0.112, 0.108))


def curl(theta, elev, length, r0, yaw=0.0, flick=1.0, lift=0.012, cran=None, squash=1.0):
    """A lock of short, thick, curly hair rooted on the crown at (azimuth
    theta from the front, elevation elev): it sets off down the skull, turned
    aside by yaw, swells, then flicks up and away from the head and hooks
    over into a point - so a head of them breaks the outline into tufts."""
    c, r = (V(*q) for q in (cran or CRAN))
    u = V(math.sin(theta) * math.cos(elev), math.sin(elev), -math.cos(theta) * math.cos(elev))
    p0 = c + r * u
    n = u / r ** 2
    n /= np.linalg.norm(n)
    down = V(0, -1, 0) if elev < 1.35 else V(math.sin(theta), 0, -math.cos(theta))
    t = down - n * (down @ n)
    t /= np.linalg.norm(t)
    side = np.cross(n, t)
    d = t * math.cos(yaw) + side * math.sin(yaw)
    hook = -t * math.sin(yaw) + side * math.cos(yaw)
    hook = hook * (1 if yaw >= 0 else -1)
    a = p0 + n * (lift - r0 * 0.5)
    b = a + d * length * 0.36 + n * lift * 0.7
    m = b + d * length * 0.32 + n * length * 0.1 * flick
    e = m + d * length * 0.2 + n * length * 0.2 * flick + hook * length * 0.08
    tip = e + d * length * 0.05 + n * length * 0.17 * flick - t * length * 0.1 * flick + hook * length * 0.16
    return stroke([a, b, m, e, tip], [r0 * 0.75, r0, r0 * 0.92, r0 * 0.6, r0 * 0.12])


def lock_coords(p, own, locks, centre):
    """Where points lie on the locks of hair that own them, so the game can
    draw every strand along its own lock (hairFibre in src/render/shaders.js):
    how far round it (m; 0 on its outside, away from centre), how far along
    it from its root (m), and how far along as a share (0 the root .. 1 the
    tip). own: the locks' columns of the ownership weights."""
    out = np.zeros((len(p), 3))
    k = own.argmax(1)
    c = V(*centre)
    for i, q in enumerate(locks):
        at = np.nonzero(k == i)[0]
        if not len(at):
            continue
        P_, x = q.pts, p[at]
        seg = np.diff(P_, axis=0)
        L = np.linalg.norm(seg, axis=1)
        s0 = np.concatenate([[0], np.cumsum(L)])
        h = np.stack([np.clip(((x - P_[j]) @ seg[j]) / L[j] ** 2, 0, 1) for j in range(len(seg))], 1)
        near = np.stack([np.linalg.norm(x - (P_[j] + h[:, j:j + 1] * seg[j]), axis=1) for j in range(len(seg))], 1)
        j = near.argmin(1)
        f = h[np.arange(len(x)), j]
        o = P_[j] + f[:, None] * seg[j]
        ax = seg[j] / L[j][:, None]
        flat = getattr(q, 'ups', None)
        up = o - c if flat is None else flat[j] + f[:, None] * (flat[j + 1] - flat[j])
        up = up - ax * (up * ax).sum(1)[:, None]
        up /= np.maximum(norm(up), 1e-6)[:, None]
        w = x - o
        side = (w * np.cross(ax, up)).sum(1)
        # (a flat lock is combed straight across; a round one, round it)
        across = np.arctan2(side, (w * up).sum(1)) * float(np.max(q.radii)) if flat is None else side
        out[at] = np.stack([across, s0[j] + f * L[j], (s0[j] + f * L[j]) / s0[-1]], 1)
    return out


def hair_details(locks, first, centre, cap=0.11):
    """Detail coordinates for a head of hair: x across the strands (m), y
    along them (m), z how far toward a lock's tip (0 on the cap under the
    locks), w which lock (a number of its own, 0..1; -1 the cap). locks: the
    strokes, their owners being columns first... of the garment's."""
    c = V(*centre)

    def details(p, n, own):
        mine = own[:, first:first + len(locks)]
        q = p - c
        out = np.stack([np.arctan2(q[:, 0], q[:, 2]) * cap, -q[:, 1], np.zeros(len(p)), np.full(len(p), -1.0)], 1)
        on = mine.sum(1) > 0.5
        out[on, :3] = lock_coords(p[on], mine[on], locks, centre)
        out[on, 3] = (mine[on].argmax(1) * 0.618034) % 1
        return out

    return details


def g_hair():
    # short, thick and curly: a cap over the skull, full on top and close at
    # the nape, and over it a mop of locks sprung out of the crown in rings,
    # each turned its own way and flicking up at its tip; the front ones
    # tumble over his forehead in points
    def mass(p):
        y = p[:, 1]
        thick = 0.009 + 0.017 * smooth(1.42, 1.53, y)
        return skull(p) - thick

    base = Prim(mass, (-0.14, 1.3, -0.16), (0.14, 1.64, 0.15))
    rnd = np.random.default_rng(12)
    D = math.pi / 180
    front, top, back = [], [], []

    def ring(ths, elev, L, r0, yaw, flick, lift=0.014, jl=0.012, jt=7):
        for i, th in enumerate(ths):
            th = th + rnd.uniform(-jt, jt)
            a = abs(((th + 180) % 360) - 180)
            g = curl(th * D, (elev + rnd.uniform(-4, 4)) * D, L + rnd.uniform(-jl, jl), r0 * rnd.uniform(0.9, 1.1), yaw * (1 if rnd.random() < 0.5 else -1) * rnd.uniform(0.5, 1.2), flick * rnd.uniform(0.75, 1.2), lift=lift)
            (front if a < 66 else back if a > 112 else top).append(g)

    # the crown
    ring(np.arange(0, 360, 60) + 10, 74, 0.058, 0.022, 0.9, 1.15, lift=0.022)
    ring(np.arange(0, 360, 32.7) + 25, 54, 0.068, 0.0215, 0.8, 1.05, lift=0.02)
    # round the head, swelling out over the temples
    ring(np.arange(60, 301, 20), 30, 0.067, 0.0205, 0.7, 1.05, lift=0.018)
    ring(np.arange(80, 281, 18), 6, 0.058, 0.0185, 0.6, 0.9, lift=0.013)
    # close down the nape
    ring(np.arange(128, 233, 21), -18, 0.05, 0.0145, 0.35, 0.5, lift=0.006, jl=0.007, jt=4)
    # the fringe: tumbling forward over his brow
    for th, yaw, L in [(-52, 0.5, 0.075), (-33, -0.35, 0.082), (-14, 0.45, 0.076), (6, -0.4, 0.084), (25, 0.35, 0.078), (45, -0.5, 0.08)]:
        front.append(curl(th * D, 38 * D, L + rnd.uniform(-0.005, 0.005), 0.0185, yaw, 0.55, lift=0.018))
    # a lock in front of each ear
    for s in (-1, 1):
        front.append(curl(s * 74 * D, 6 * D, 0.058, 0.0125, s * 0.25, 0.2, lift=0.005))
    locks = front + top + back

    def field(p):
        d = smax(base(p), hairline(p) - p[:, 1], 0.01)
        for q in locks:
            d = smin(d, q(p), 0.0045)
        return d

    owners = [(base, rigid('head'))]
    owners += [(q, rigid('hairF')) for q in front]
    owners += [(q, rigid('hairT')) for q in top]
    owners += [(q, rigid('hairB')) for q in back]
    g = head_garment(Garment('hair', MAT['hair'], 0.0022, (-0.2, 1.3, -0.2), (0.2, 1.69, 0.2), field, owners, 5200, tau=0.006, outline=0.6))
    det = hair_details(locks, 1, CRAN[0])
    g.details = lambda p, n, own: det(to_head(p), n, own)
    return g


def g_tee():
    # a dark tee, showing at his neck and down the front where the puffer
    # hangs open
    prims = jacket_prims()
    neck = round_cone((0, 1.15, 0.01), (0, 1.235, 0.006), 0.056, 0.05)

    def field(p):
        y = p[:, 1]
        t = jacket_body(p, prims) + 0.017 + 0.004 * creases(p, (20, 5, 20), 31)
        t = smax(t, np.abs(p[:, 0]) - 0.07, 0.01)
        t = smax(t, p[:, 2] + 0.03, 0.01)
        t = smax(t, 0.725 - y, 0.006)
        return smin(neck(p), smax(t, y - 1.17, 0.01), 0.02)

    front = Prim(field, (-0.09, 0.71, -0.17), (0.09, 1.2, 0.0))
    return Garment('tee', MAT['tee'], 0.0045, (-0.1, 0.7, -0.17), (0.1, 1.3, 0.09), field, [(neck, rigid('chest')), (front, by_y([(0.79, 'hips'), (0.9, 'spine'), (1.0, 'spine'), (1.08, 'chest')]))], 1000, outline=0.0)


TORSO_SEAMS = (0.805, 0.094, 4)
SLEEVE_SEAMS = (0.105, 0.09, 3)
CUFF_U = 0.352


# The puffer's volumes (centre, radii): the yoke slopes from the collar into
# a rounded cap over each shoulder joint, so the sleeves grow out of the
# shoulders instead of hanging under a shelf.
JACKET = dict(
    belly=((0, 0.8, 0.006), (0.19, 0.15, 0.15)),
    chest=((0, 1.045, 0.012), (0.153, 0.16, 0.128)),
    shoulders=((0, 1.138, 0.012), (0.155, 0.08, 0.11)),
    cap=0.084,  # shoulder caps, centred a little down each arm
    blend=0.06,  # how softly the sleeves join the body
)


def jacket_prims():
    """The puffer's volumes: belly, chest, the shoulders' yoke, the hollow cut
    under its hem, and per side the shoulder cap, upper sleeve, forearm and
    cuff."""
    J = JACKET
    belly = ellipsoid(*J['belly'])
    chest = ellipsoid(*J['chest'])
    shoulders = ellipsoid(*J['shoulders'])
    hollow = ellipsoid((0, 0.715, 0.006), (0.165, 0.05, 0.127))
    sleeves = []
    for S, E, W, d, out in [arm_frame(s) for s, _ in SIDES]:
        sleeves.append((
            round_cone(S + 0.02 * d, E, 0.077, 0.072),
            round_cone(E, W - 0.03 * d, 0.072, 0.063),
            round_cone(W - 0.045 * d, W + 0.012 * d, 0.05, 0.047),
            S, d,
            ellipsoid(S + 0.03 * d - 0.012 * out, (J['cap'], J['cap'], J['cap'] * 0.95)),
        ))
    return belly, chest, shoulders, hollow, sleeves


def jacket_body(p, prims):
    belly, chest, shoulders, hollow, sleeves = prims
    t = smin(belly(p), chest(p), 0.09)
    t = smin(t, shoulders(p), 0.05)
    for up, lo, cuff, S, d, cap in sleeves:
        t = smin(t, cap(p), 0.05)
    return t


def jacket_smooth(p, prims):
    """The jacket without its quilting: the surface the cape and hood lie on."""
    t = jacket_body(p, prims)
    for up, lo, cuff, S, d, cap in prims[4]:
        t = smin(t, smin(up(p), lo(p), 0.02), JACKET['blend'])
    return t


STAND_COLLAR = dict(c=(0.0, 1.21, 0.008), R=0.071, lean=-0.2, t=0.0105, front=0.062, back=0.068)


def stand_collar():
    """The puffer's stand-up collar: a soft padded funnel round the base of
    the neck, leaning in a little, higher at the back, open at the throat to
    show the tee - it seats the neck in the jacket the way the reference does."""
    S = STAND_COLLAR
    c = V(*S['c'])

    def fn(p):
        q = p - c
        x, y, z = q[:, 0], q[:, 1], q[:, 2]
        rho = np.sqrt(x ** 2 + (z / 0.96) ** 2)
        yy = clamp(y, 0, 0.08)
        R = S['R'] - S['lean'] * yy
        top = S['front'] + (S['back'] - S['front']) * smooth(-0.07, 0.07, z)
        d = np.abs(rho - R) - S['t'] * (1 - 0.25 * smooth(0, top, y))
        d = smax(d, y - top, 0.009)
        d = smax(d, -0.04 - y, 0.01)
        # open at the throat, the opening widening toward the top
        gap = np.maximum(np.abs(x) - (0.022 + 0.5 * np.maximum(y, 0)), z + 0.03)
        return smax(d, -gap, 0.006)

    return Prim(fn, c - V(0.11, 0.05, 0.11), c + V(0.11, 0.08, 0.11))


def g_jacket():
    prims = jacket_prims()
    belly, chest, shoulders, hollow, sleeves = prims
    collar = stand_collar()
    arms = [arm_frame(s) for s, _ in SIDES]

    def torso_y(p):
        return p[:, 1] + 0.01 * clamp(-p[:, 2] / 0.15, 0, 1)

    def field(p):
        y = p[:, 1]
        t = jacket_body(p, prims)
        t = smax(t, 0.728 - y, 0.022)
        t = smax(t, -hollow(p), 0.008)
        ty = torso_y(p)
        t = t + (seams(ty, *TORSO_SEAMS) + puckers(p, ty, *TORSO_SEAMS)) * smooth(1.13, 1.09, y)
        t = smin(t, collar(p), 0.018)
        for up, lo, cuff, S, d, cap in sleeves:
            u = (p - S) @ d
            sl = smin(up(p), lo(p), 0.02) + (seams(u, *SLEEVE_SEAMS) + puckers(p, u, *SLEEVE_SEAMS)) * smooth(0.04, 0.08, u)
            sl = smin(sl, cuff(p), 0.008)
            t = smin(t, sl, JACKET['blend'])
        # (hanging open down the front, a little wider toward the top)
        gap = np.maximum(np.abs(p[:, 0]) - (0.026 + 0.03 * smooth(1.0, 1.2, y) + 0.006 * smooth(0.85, 0.74, y)), p[:, 2] + 0.05)
        return smax(t, -gap, 0.009)

    torso_w = by_y([(0.79, 'hips'), (0.9, 'spine'), (1.0, 'spine'), (1.08, 'chest')])
    owners = [(belly, torso_w), (chest, torso_w), (shoulders, torso_w), (collar, by_y([(1.235, 'chest'), (1.3, 'neck')]))]
    n_torso = len(owners)
    for (up, lo, cuff, S, d, cap), (s, L) in zip(sleeves, SIDES):
        # (the padded cap blends over a long stretch, so a swinging arm bends
        # the shoulder rather than hinging at a seam; the cap itself rides
        # half on the collarbone, half on the arm)
        w = by_axis(S, d, [(-0.02, 'clav' + L), (0.1, 'arm' + L), (0.185, 'arm' + L), (0.235, 'fore' + L)])
        owners += [(up, w), (lo, w), (cuff, rigid('fore' + L)), (cap, w)]

    def details(p, n, own):
        torso = own[:, :n_torso].sum(1)
        S = np.where(p[:, :1] < 0, arms[0][0], arms[1][0])
        d = np.where(p[:, :1] < 0, arms[0][3], arms[1][3])
        u = ((p - S) * d).sum(1)
        return np.stack([(torso_y(p) - TORSO_SEAMS[0]) / TORSO_SEAMS[1], (u - SLEEVE_SEAMS[0]) / SLEEVE_SEAMS[1], torso, u], 1)

    return Garment('jacket', MAT['jacket'], 0.005, (-0.47, 0.68, -0.21), (0.47, 1.32, 0.21), field, owners, 6400, tau=0.015, details=details, outline=0.7)


SHORTS_HEM = 0.552


def g_shorts():
    pelvis = ellipsoid((0, 0.775, 0.008), (0.148, 0.125, 0.12))
    legs = [round_cone((s * 0.085, 0.7, 0.006), (s * 0.1, 0.545, 0.008), 0.083, 0.078) for s, _ in SIDES]
    holes = [round_cone((s * 0.094, 0.62, 0.008), (s * 0.1, 0.5, 0.008), 0.06, 0.065) for s, _ in SIDES]

    def inseam(p):
        x, y = p[:, 0], p[:, 1]
        return np.maximum(np.abs(x) - (0.004 + np.maximum(0, 0.665 - y) * 0.25), y - 0.665)

    def field(p):
        d = pelvis(p)
        for q in legs:
            d = smin(d, q(p), 0.04)
        d = smax(d, -inseam(p), 0.012)
        d = d + 0.0055 * creases(p, (15, 6, 15), 41) * smooth(0.8, 0.72, p[:, 1])
        d = smax(d, SHORTS_HEM - p[:, 1], 0.01)
        for q in holes:
            d = smax(d, -q(p), 0.008)
        return d

    owners = [(pelvis, rigid('hips'))] + [(q, by_y([(0.66, 'thigh' + L), (0.72, 'hips')])) for q, (s, L) in zip(legs, SIDES)]
    g = Garment('shorts', MAT['shorts'], 0.0035, (-0.2, 0.51, -0.15), (0.2, 0.92, 0.16), field, owners, 2200, tau=0.02, outline=0.7)
    g.loose = lambda p, n, own: 0.6 * smooth(0.72, 0.6, unstretch_y(p[:, 1]))
    return g


SOCK_Y = 0.36


def g_legs():
    prims, owners = [], []
    for s, L in SIDES:
        kn = HIP_JOINT[1] - THIGH
        w = by_y([(0.13, 'foot' + L), (0.17, 'shin' + L), (kn - 0.03, 'shin' + L), (kn + 0.025, 'thigh' + L)])
        thigh = round_cone((s * 0.085, 0.69, 0.004), (s * 0.088, kn, 0.0), 0.067, 0.045)
        calf = round_cone((s * 0.088, kn - 0.005, 0.002), (s * 0.09, 0.39, 0.014), 0.044, 0.049)
        shin = round_cone((s * 0.09, 0.39, 0.012), (s * 0.09, 0.13, 0.002), 0.047, 0.031)
        knee = ellipsoid((s * 0.088, kn + 0.006, -0.028), (0.026, 0.03, 0.017))
        cuff = torus_y((s * 0.09, SOCK_Y, 0.008), 0.047, 0.0045)
        prims.append((thigh, calf, shin, knee, cuff))
        owners += [(q, w) for q in (thigh, calf, shin, knee, cuff)]

    def field(p):
        out = np.full(len(p), 1.0)
        for thigh, calf, shin, knee, cuff in prims:
            d = smin(smin(thigh(p), calf(p), 0.03), shin(p), 0.05)
            d = smin(d, knee(p), 0.02)
            d = smin(d, cuff(p), 0.006)
            out = np.minimum(out, d)
        return out

    return Garment('legs', MAT['leg'], 0.004, (-0.17, 0.08, -0.08), (0.17, 0.78, 0.08), field, owners, 1800, tau=0.015, outline=0.7)


BOOT_X = 0.09


# His hiking boots, as they are on his card: tan suede cut mid-height round the
# ankle, a rubber sole that's cut into lugs and climbs a little over the toe
# and up the heel, a low panel all round against the mud, black laces, a loop
# to pull them on by.
def boot_guard(z):
    """How far up from the sole the mud panel comes."""
    return 0.012 + 0.02 * smooth(-0.13, -0.19, z) + 0.03 * smooth(0.02, 0.07, z)


def boot_pattern():
    import shoes as K

    guard = lambda k, y, z: y - k.sole_top(z) - boot_guard(z)
    # the vamp's joined to the quarters along a line down from the lacing
    vamp = lambda y, z: z + 0.06 + 0.9 * (y - 0.075)

    def parts(k, u, y, z, out):
        out = np.where((vamp(y, z) < 0), K.PART['panel'], out)
        return np.where(guard(k, y, z) < 0, K.PART['toe'], out)

    def carve(k, u, y, z):
        return K.seam(guard(k, y, z), 0.0024) + K.seam(vamp(y, z), 0.0026)

    def loop(k, u, y, z):
        q = np.stack([np.abs(u) - 0.0075, np.abs(y - 0.186) - 0.017, np.abs(z - 0.066) - 0.001], 1)
        return norm(np.maximum(q, 0)) + np.minimum(q.max(1), 0) - 0.003

    return dict(
        x=BOOT_X, toe=-0.205, heel=0.086, wide=0.98,
        crown=[(-0.205, 0.074), (-0.178, 0.09), (-0.15, 0.094), (-0.12, 0.1), (-0.09, 0.114), (-0.062, 0.14), (-0.035, 0.165), (0.0, 0.155), (0.05, 0.125), (0.086, 0.115)], round=2.35,
        ankle=dict(y=[0.03, 0.08, 0.12, 0.155, 0.19, 0.24], rx=[0.043, 0.041, 0.0395, 0.041, 0.043, 0.044], rz=[0.054, 0.052, 0.049, 0.049, 0.051, 0.052], cz=[0.028, 0.025, 0.02, 0.013, 0.01, 0.01]),
        top=[(-0.06, 0.186), (-0.035, 0.178), (0.0, 0.164), (0.03, 0.167), (0.065, 0.182)], hole=0.0075, floor=0.12, pad=(0.0035, 0.011), blend=0.028,
        sole=[(-0.205, 0.054), (-0.18, 0.046), (-0.14, 0.034), (-0.05, 0.032), (0.02, 0.036), (0.06, 0.044), (0.086, 0.05)],
        ground=[(-0.205, 0.022), (-0.175, 0.009), (-0.14, 0.001), (-0.1, 0.0), (-0.04, 0.005), (0.0, 0.005), (0.02, 0.0), (0.065, 0.0), (0.086, 0.007)],
        proud=(0.0025, 0.0065), line=(0.56, 0.0022), lugs=(0.034, 0.0065), edge=0.0035,
        tongue=(0.207, -0.045, 0.022, 0.0042), lean=0.2,
        stay={'at': (-0.128, 0.092), 'half': (0.008, 0.0155), 'wide': 0.0135, 'proud': 0.0024},
        laces=(4, 0.0027), parts=parts, carve=carve, extra=loop, bend=(-0.1, 0.022), shin=(0.15, 0.2),
    )


def g_boots():
    import shoes as K

    return K.make_shoes(boot_pattern(), MAT['boot'], 0.0022, 4400, 0.62, 'boots')


# His hands (tools/runner/hands.py): big and blunt-fingered, a bruiser's.
# They're sculpted after the stretch, where the stretched wrists are, so
# they keep their shape rather than being drawn out long with his arms.
# (seated a little way out of his big puffer cuffs, which come down over
# the wrist, so the backs of his hands and his knuckles show below them)
HAND_SIZE = 0.16
HAND_OUT = 0.03
HAND_LOOK = dict(slim=1.14, knuckles=1.4, palm=1.18, wrist=1.3)
HANDS = {}


def make_hands():
    import hands
    fw = V(0, 0, -1)
    for s, L in SIDES:
        S, E, W, dn, out = arm_frame(s)
        Ws, Es = stretch_p(W), stretch_p(E)
        a = (Ws - Es) / np.linalg.norm(Ws - Es)
        d = np.cross(fw, a) * -s
        HANDS[L] = hands.Hand(s, L, Ws + HAND_OUT * a, a, d, fw, HAND_SIZE, **HAND_LOOK)
    return HANDS


def g_hand(s, L):
    """A hand and its wrist, up into the cuff of the sleeve (stretched space:
    see make_hands)."""
    H = HANDS[L]
    wrist = round_cone(H.W - (0.04 + HAND_OUT) * H.a, H.W - 0.004 * H.a, 0.031, 0.028)
    owners = [(wrist, by_axis(H.W, H.a, [(-0.012 - HAND_OUT, 'fore' + L), (0.014 - HAND_OUT, 'hand' + L)]))] + H.parts()

    def field(p):
        return smin(wrist(p), H.field(p), 0.012)

    lo, hi = H.box()
    lo = np.minimum(lo, H.W - 0.08)
    hi = np.maximum(hi, H.W + 0.08)
    g = Garment('hand' + L, MAT['hand'], 0.0013, lo, hi, field, owners, 3400, tau=0.0009, outline=0.75)
    g.sparse = True
    return g


def g_hood():
    """What sits still of the cape: the gathered roll round the base of the
    neck, the toggle that closes it at the throat, and the hood lying bunched
    on the upper back (over the simulated cloth, which hangs from under the
    roll)."""
    C, H = COLLAR, HOOD
    prims = jacket_prims()
    c = V(*C['c'])
    Rm = rot_x(-math.atan(C['slope']))

    def roll_parts(p):
        q = (p - c) @ Rm
        th = np.arctan2(q[:, 0], q[:, 2])
        rho = np.sqrt(q[:, 0] ** 2 + (q[:, 2] / C['sz']) ** 2)
        # soft gathers, fuller at the back where the hood is drawn in, and
        # smoothing out toward the toggle at the throat
        g = 1 + 0.13 * np.sin(th * C['gathers']) * smooth(2.75, 2.2, np.abs(th))
        r = C['r'] * g * (1 + 0.22 * smooth(1.3, 0.2, np.abs(th)))
        return np.sqrt((rho - C['R']) ** 2 + q[:, 1] ** 2) - r, th

    roll = Prim(lambda p: roll_parts(p)[0], c - V(0.11, 0.06, 0.11), c + V(0.11, 0.06, 0.11))
    front = c + V(0, -C['slope'] * C['R'] * C['sz'], -C['R'] * C['sz'])
    cord = round_cone(front + V(-0.026, -0.005, -0.014), front + V(0.026, -0.005, -0.014), 0.0032, 0.0032)
    beads = [ellipsoid(front + V(x, -0.005, -0.017), (r, r, r)) for x, r in ((-0.027, 0.0092), (0.0, 0.0068), (0.027, 0.0092))]
    toggle = Prim(lambda p: np.min([smin(b.fn(p), cord.fn(p), 0.002) for b in beads], axis=0), front - 0.05, front + 0.05)

    def hood_parts(p):
        x, y = p[:, 0], p[:, 1]
        J = jacket_smooth(p, prims)
        t = clamp((H['mid'] - y) / (H['mid'] - H['tip']), 0, 1)
        tt = clamp((y - H['mid']) / (H['top'] - H['mid']), 0, 1)
        hw = (H['half'] * (1 - t ** 2) ** 0.7 + 0.003) * (1 - 0.3 * tt ** 2)
        a = clamp(np.abs(x) / hw, 0, 1)
        body = smooth(H['tip'] - 0.004, H['tip'] + 0.055, y) * (1 - 0.45 * smooth(H['mid'], H['top'] + 0.01, y))
        # the seam down the middle of the hood sinks into a soft crease
        crease = 0.0032 * creases(p, (24, 8, 24), 51) * body + 0.009 * np.exp(-(x / 0.017) ** 2) * smooth(H['tip'], H['tip'] + 0.07, y) * smooth(H['top'], H['mid'] - 0.02, y)
        puff = H['puff'] * (1 - a ** 2) ** 0.6 * body - crease
        return J, hw, puff

    def hood_fn(p):
        y, z = p[:, 1], p[:, 2]
        J, hw, puff = hood_parts(p)
        d = np.maximum(J - (H['inner'] + 0.004 + puff), H['inner'] - J)
        d = smax(d, np.abs(p[:, 0]) - hw, 0.008)
        d = smax(d, H['tip'] - y, 0.008)
        d = smax(d, y - (H['top'] + 0.02), 0.008)
        return smax(d, 0.015 - z, 0.01)

    hood = Prim(hood_fn, (-0.15, H['tip'] - 0.01, -0.02), (0.15, H['top'] + 0.04, 0.22))

    def field(p):
        d = smin(roll(p), hood(p), 0.014)
        return smin(d, toggle(p), 0.004)

    roll_w = by_y([(1.235, 'chest'), (1.29, 'neck')])
    owners = [(roll, roll_w), (hood, rigid('chest')), (toggle, rigid('chest'))]

    def details(p, n, own):
        # x: across the hood (0 on its seam), y: in from its edge (m), z: on
        # the hood rather than the roll, w: the lining showing in its opening
        J, hw, puff = hood_parts(p)
        on_hood = own[:, 1]
        lining = on_hood * smooth(H['top'] - 0.03, H['top'] - 0.012, p[:, 1]) * (p[:, 2] > 0.02)
        edge = np.minimum(hw - np.abs(p[:, 0]), (p[:, 1] - H['tip']) * 0.8)
        edge = np.where(on_hood > 0.5, edge, 1.0)
        return np.stack([p[:, 0] / np.maximum(hw, 1e-3), edge, on_hood, lining], 1)

    def mats(p, n, own):
        return np.where(own[:, 2] > 0.5, MAT['brass'], MAT['hood'])

    return Garment('hood', MAT['hood'], 0.0028, (-0.16, 1.02, -0.12), (0.16, 1.3, 0.23), field, owners, 3000, tau=0.008, details=details, mats=mats, outline=0.7)


def g_pouch():
    P = V(*POUCH)
    lid = P + V(*POUCH_LID)
    strap = round_box(P + V(0, -0.005, 0), (0.008, 0.03, 0.014), 0.004)
    body = round_box(P + V(-0.012, -0.068, 0), (0.022, 0.036, 0.038), 0.012)
    flap = round_box(lid + V(-0.002, -0.018, 0), (0.006, 0.022, 0.039), 0.005)
    snap = ellipsoid(lid + V(-0.008, -0.034, 0), (0.005, 0.007, 0.007))

    def field(p):
        d = smin(strap(p), body(p), 0.008)
        d = smin(d, flap(p), 0.004)
        return smin(d, snap(p), 0.002)

    owners = [(strap, rigid('pouch')), (body, rigid('pouch')), (flap, rigid('pouchLid')), (snap, rigid('pouchLid'))]

    def details(p, n, own):
        return np.stack([own[:, 2], np.zeros(len(p)), np.zeros(len(p)), np.zeros(len(p))], 1)

    def mats(p, n, own):
        return np.where(own[:, 3] > 0.5, MAT['brass'], MAT['pouch'])

    return Garment('pouch', MAT['pouch'], 0.0025, P + V(-0.06, -0.12, -0.06), P + V(0.03, 0.04, 0.06), field, owners, 700, tau=0.006, details=details, mats=mats)


def cloth_colliders():
    """The volumes the cape's cloth is kept out of, in bind space, each with
    the bone that carries it: the jacket's own (ellipsoids and round cones,
    exactly as sculpted) and the shorts' seat."""
    J = JACKET
    ell = lambda bone, cr: dict(bone=bone, kind='ell', c=list(cr[0]), r=list(cr[1]))
    out = [
        ell('chest', J['chest']),
        ell('chest', J['shoulders']),
        ell('spine', J['belly']),
        dict(bone='hips', kind='ell', c=[0, 0.775, 0.008], r=[0.15, 0.127, 0.122]),
    ]
    for (s, L) in SIDES:
        S, E, W, d, o = arm_frame(s)
        cap = S + 0.03 * d - 0.012 * o
        # (the cap's top rides mostly on the collarbone, as it is weighted)
        out.append(dict(bone='clav' + L, kind='cap', a=list(cap - 0.012 * d), b=list(cap + 0.02 * d), ra=J['cap'] + 0.004, rb=J['cap']))
        out.append(dict(bone='arm' + L, kind='cap', a=list(S + 0.02 * d), b=list(E), ra=0.077, rb=0.072))
        out.append(dict(bone='fore' + L, kind='cap', a=list(E), b=list(W - 0.03 * d), ra=0.072, rb=0.063))
    return [{k: (round(float(v), 5) if isinstance(v, float) else [round(float(x), 5) for x in v] if isinstance(v, list) else v) for k, v in c.items()} for c in out]


# --------------------------------------------------------------------------------
# meshing, weights, export
# --------------------------------------------------------------------------------


def sample(field, pts, chunk=400000):
    return np.concatenate([field(pts[i:i + chunk]) for i in range(0, len(pts), chunk)])


def gradient(field, p, e=5e-4):
    g = np.zeros_like(p)
    for k in range(3):
        o = np.zeros(3)
        o[k] = e
        g[:, k] = (field(p + o) - field(p - o)) / (2 * e)
    return g / np.maximum(norm(g), 1e-9)[:, None]


def sparse_volume(field, axes, h, step=4):
    """The field on the grid, but only worked out near the surface: sampled
    first every `step` cells, and then finely only in the coarse cells the
    surface could pass through (the rest take the sign of the coarse sample
    nearest them, which is all marching cubes needs of them). For fine
    things - fingers - in a big box."""
    n = [len(x) for x in axes]
    cax = [x[::step] for x in axes]
    cgrid = np.stack(np.meshgrid(*cax, indexing='ij'), -1).reshape(-1, 3)
    cv = sample(field, cgrid).reshape([len(x) for x in cax])
    # a coarse cell is live if the surface may cross it: any corner within
    # a cell's diagonal of it (with room to spare, the fields being near
    # enough distances)
    near = np.abs(cv) < 1.8 * step * h
    nc = near.shape
    # (each coarse cell runs from its coarse point to the next: live if any
    # of its eight corners is near)
    nearp = np.pad(near, ((0, 1), (0, 1), (0, 1)), mode='edge')
    cell = np.zeros(nc, bool)
    for dx in (0, 1):
        for dy in (0, 1):
            for dz in (0, 1):
                cell |= nearp[dx : dx + nc[0], dy : dy + nc[1], dz : dz + nc[2]]
    rep = lambda x: np.repeat(np.repeat(np.repeat(x, step, 0), step, 1), step, 2)[: n[0], : n[1], : n[2]]
    # (away from the surface, the coarse sample at the start of its cell:
    # far enough from zero that no triangle is ever made there)
    vol = rep(cv).copy()
    fine = rep(cell)
    idx = np.nonzero(fine)
    pts = np.stack([axes[0][idx[0]], axes[1][idx[1]], axes[2][idx[2]]], -1)
    vol[idx] = sample(field, pts)
    return vol


def settle(field, p, reach, steps=2):
    """Points near a surface, moved onto it."""
    for _ in range(steps):
        n = gradient(field, p)
        p = p - np.clip(field(p), -reach, reach)[:, None] * n
    return p


# How true to the sculpt a mesh is made, after it's been simplified: an edge
# whose middle lies further than FLAT off the surface (m), or whose ends face
# further apart than TURN while it's longer than SHORT, is split and its middle
# settled onto the surface - so a leg's outline is a curve, not a string of
# corners, and the light turns over a shoe instead of breaking into facets.
# Triangles go only where the shape turns: flat cloth keeps the few it had. The
# worst are split first, until the garment has GROW times the triangles it was
# simplified to. (A garment can ask for its own: g.true = (flat, turn, short),
# g.grow.)
TRUE = (0.0005, math.cos(math.radians(24)), 0.0065)
GROW = 1.6


def refine(g, v, f, rounds=5):
    flat, turn, short = getattr(g, 'true', None) or TRUE
    if not g.target:
        return v, f
    most = int(max(len(f), g.target) * (getattr(g, 'grow', None) or GROW))
    for _ in range(rounds):
        e = np.sort(np.concatenate([f[:, [0, 1]], f[:, [1, 2]], f[:, [2, 0]]]), 1)
        e, back = np.unique(e, axis=0, return_inverse=True)
        back = back.reshape(3, -1).T  # each triangle's three edges: 01, 12, 20
        a, b = v[e[:, 0]], v[e[:, 1]]
        n = gradient(g.field, v)
        long = norm(b - a)
        mid = (a + b) / 2
        off = np.abs(g.field(mid))
        # (off by more than the edge is long is no curve: a gap it spans)
        err = np.maximum(np.where(off < 0.4 * long, off / flat, 0), np.where(long > short, (1 - dot(n[e[:, 0]], n[e[:, 1]])) / (1 - turn), 0))
        err[long < 0.003] = 0
        # (the worst of them first, and no more than there's room for: each
        # edge cut makes two more triangles)
        room = (most - len(f)) // 2
        if room <= 0:
            break
        if (err > 1).sum() > room:
            err = np.where(err >= np.partition(err, -room)[-room], err, 0)
        split = err > 1
        if not split.any():
            break
        at = np.full(len(e), -1)
        at[split] = len(v) + np.arange(split.sum())
        L = long[split]
        m = mid[split]
        for _ in range(2):
            m = m - np.clip(g.field(m), -0.3 * L, 0.3 * L)[:, None] * gradient(g.field, m)
        v = np.concatenate([v, m])
        cut = at[back]
        how = (cut >= 0).sum(1)
        out = [f[how == 0]]
        T, X = f[how == 3], cut[how == 3]
        out += [np.stack(k, 1) for k in ((T[:, 0], X[:, 0], X[:, 2]), (T[:, 1], X[:, 1], X[:, 0]), (T[:, 2], X[:, 2], X[:, 1]), (X[:, 0], X[:, 1], X[:, 2]))]
        for r in range(3):
            # (turned so the edge that's cut - or the one that isn't - is 01)
            p, q, o = r, (r + 1) % 3, (r + 2) % 3
            k = (how == 1) & (cut[:, r] >= 0)
            T, x = f[k], cut[k][:, r]
            out += [np.stack([T[:, p], x, T[:, o]], 1), np.stack([x, T[:, q], T[:, o]], 1)]
            k = (how == 2) & (cut[:, r] < 0)
            T, x, y = f[k], cut[k][:, q], cut[k][:, o]
            out += [np.stack([x, T[:, o], y], 1)]
            # (the four-sided rest, across its shorter diagonal)
            d = norm(v[T[:, p]] - v[x]) < norm(v[T[:, q]] - v[y])
            out += [np.where(d[:, None], np.stack([T[:, p], T[:, q], x], 1), np.stack([T[:, p], T[:, q], y], 1)),
                    np.where(d[:, None], np.stack([T[:, p], x, y], 1), np.stack([T[:, q], x, y], 1))]
        f = np.concatenate(out)
    return v, f


def polygonise(g):
    h = g.h
    axes = [np.arange(g.lo[k], g.hi[k] + h, h) for k in range(3)]
    if getattr(g, 'sparse', True):
        vol = sparse_volume(g.field, axes, h)
    else:
        grid = np.stack(np.meshgrid(*axes, indexing='ij'), -1).reshape(-1, 3)
        vol = sample(g.field, grid).reshape(len(axes[0]), len(axes[1]), len(axes[2]))
    edge = np.concatenate([vol[0].ravel(), vol[-1].ravel(), vol[:, 0].ravel(), vol[:, -1].ravel(), vol[:, :, 0].ravel(), vol[:, :, -1].ravel()])
    if (edge <= 0).any():
        print(f'  warning: {g.name} touches its box', file=sys.stderr)
    verts, faces, _, _ = marching_cubes(vol, 0.0, spacing=(h, h, h))
    verts += g.lo
    if g.target and len(faces) > g.target:
        full = verts, faces.astype(np.int32)
        verts, faces = fast_simplification.simplify(*full, target_count=g.target, agg=5)
        # (short of its target, it has been tearing thin things apart to get
        # there - a strap's face, a fin: gently, then, and as many as it takes)
        if len(faces) > g.target:
            verts, faces = fast_simplification.simplify(*full, target_count=g.target, agg=3)
    # back onto the exact surface, with normals from the field itself
    verts = settle(g.field, verts, h)
    verts, faces = refine(g, verts, faces.astype(np.int64))
    n = gradient(g.field, verts)
    a, b, c = verts[faces[:, 0]], verts[faces[:, 1]], verts[faces[:, 2]]
    fn = np.cross(b - a, c - a)
    if dot(fn, n[faces[:, 0]] + n[faces[:, 1]] + n[faces[:, 2]]).mean() < 0:
        faces = faces[:, ::-1]
    return verts, n, faces


def skin_weights(g, p):
    ds = np.stack([o(p) for o, _ in g.owners], 1)
    own = np.exp(-(ds - ds.min(1, keepdims=True)) / g.tau)
    own /= own.sum(1, keepdims=True)
    W = np.zeros((len(p), len(BONES)))
    rows = np.arange(len(p))
    for i, (_, fn) in enumerate(g.owners):
        for b, w in fn(p):
            np.add.at(W, (rows, b), own[:, i] * w) if np.ndim(b) else np.add.at(W[:, b], rows, own[:, i] * w)
    top = np.argsort(-W, 1)[:, :4]
    tw = np.take_along_axis(W, top, 1)
    tw /= np.maximum(tw.sum(1, keepdims=True), 1e-9)
    # quantise to bytes summing to exactly 255
    q = np.floor(tw * 255).astype(int)
    q[:, 0] += 255 - q.sum(1)
    return top.astype(np.uint8), q.astype(np.uint8), own


# --------------------------------------------------------------------------------
# what is baked into every vertex so that the game needn't work it out: four
# bytes (the shader's aShade) -
#   x  how open the surface is to the sky (1) or shut in by what's round it
#      (0): the shade under a chin, a hat's brim, a hem, down in a fold,
#      inside a sleeve - taken from every garment's field together
#   y  how it curves: 0.5 flat, above it a ridge or an edge that catches the
#      light (the back of a fold, the crown of a lock of hair), below it a
#      crease that holds the shade
#   z  how long the fur grows there (a share of FUR_MAX)
#   w  how loosely it hangs: 0 on the body, 1 at a free hem (the game sways
#      and ripples it)
# A garment gives its fur and its looseness, if it has any, as g.fur and
# g.loose: functions of (points, normals, owners).
# --------------------------------------------------------------------------------

FUR_MAX = 0.045
AO_AT = ((0.006, 0.16), (0.014, 0.22), (0.03, 0.26), (0.06, 0.22), (0.11, 0.14))


def scene_field(garments):
    """Every garment's field as one (each asked only near its own box)."""
    solid = [g for g in garments if hasattr(g, 'lo') and not getattr(g, 'clear', False)]

    def fn(p):
        out = np.full(len(p), 0.3)
        for g in solid:
            near = np.all((p > g.lo - 0.02) & (p < g.hi + 0.02), axis=1)
            if near.any():
                out[near] = np.minimum(out[near], g.field(p[near]))
        return out

    return fn


def bake_shade(garments, spans, P, N, owns):
    F = scene_field(garments)
    occ = sum(in_parallel(lambda k: AO_AT[k][1] * np.clip((AO_AT[k][0] - F(P + N * AO_AT[k][0])) / AO_AT[k][0], 0, 1), len(AO_AT)))
    # the curve: how far off the surface you come out, stepping along it
    t1 = np.cross(N, np.where(np.abs(N[:, 1:2]) < 0.9, V(0, 1, 0), V(1, 0, 0)))
    t1 /= np.maximum(norm(t1), 1e-9)[:, None]
    t2 = np.cross(N, t1)
    curve = np.zeros(len(P))
    fur, loose = np.zeros(len(P)), np.zeros(len(P))
    for g, (a, b), own in zip(garments, spans, owns):
        p, n = P[a:b], N[a:b]
        for e, w in ((0.005, 0.5), (0.012, 0.5)) if hasattr(g, 'lo') else ():
            curve[a:b] += w * sum(np.clip(g.field(p + s * e * t[a:b]), -e, e) for t in (t1, t2) for s in (-1, 1)) / (4 * e)
        if getattr(g, 'fur', None):
            fur[a:b] = g.fur(p, n, own)
        if getattr(g, 'loose', None):
            loose[a:b] = g.loose(p, n, own)
    q = lambda x: np.round(np.clip(x, 0, 1) * 255).astype(np.uint8)
    return np.stack([q(1 - 1.35 * occ), q(0.5 + 1.6 * curve), q(fur / FUR_MAX), q(loose)], 1)


def cut_materials(g, v, f):
    """The mesh cut along the lines where one of a garment's materials meets
    another, one material to a triangle: returns its points, triangles and
    each point's material, the points on a line doubled, one of each. (The
    shader is handed a material's number blended across each triangle; from 4
    to 9 it would pass through 5, 6, 7 and 8 on the way, a fringe of
    everything else he wears - and whole triangles given to one side or the
    other would leave the line toothed.) Where an edge crosses the line is
    found by halving it; a point already close by is moved onto the line
    rather than another put in beside it. (A garment whose shader tells its
    parts by a number in one of its details - g.parts, which one - is cut
    along those instead.)"""

    def at(p):
        n, own = gradient(g.field, p), skin_weights(g, p)[2]
        if getattr(g, 'parts', None) is not None:
            return np.round(g.details(p, n, own)[:, g.parts]).astype(int)
        return np.asarray(g.mats(p, n, own))

    v, m = v.copy(), at(v)
    e = np.unique(np.sort(np.concatenate([f[:, [0, 1]], f[:, [1, 2]], f[:, [2, 0]]]), 1), axis=0)
    e = e[m[e[:, 0]] != m[e[:, 1]]]
    if not len(e):
        return v, f, m
    a, b = v[e[:, 0]], v[e[:, 1]]
    lo, hi = np.zeros(len(e)), np.ones(len(e))
    for _ in range(9):
        t = (lo + hi) / 2
        mine = at(a + (b - a) * t[:, None]) == m[e[:, 0]]
        lo, hi = np.where(mine, t, lo), np.where(mine, hi, t)
    t = (lo + hi) / 2
    x = a + (b - a) * t[:, None]
    # points near the line, moved onto it (each to its nearest crossing)
    near = {}
    for k in range(len(e)):
        for i, d in ((e[k, 0], t[k]), (e[k, 1], 1 - t[k])):
            if d < 0.3 and d < near.get(int(i), (1.0, 0))[0]:
                near[int(i)] = (d, k)
    for i, (_, k) in near.items():
        v[i] = x[k]
    # and the rest cut where they cross
    cut, pts = {}, []
    for k, (i, j) in enumerate(e):
        if int(i) not in near and int(j) not in near:
            cut[(int(i), int(j))] = len(v) + len(pts)
            pts.append(x[k])
    X = lambda i, j: cut[(min(i, j), max(i, j))]
    free = np.ones(len(v), bool)
    free[list(near)] = False
    tm, tf = m[f], free[f]
    plain = np.nonzero(tf.all(1) & (tm == tm[:, :1]).all(1))[0]
    tris, mats = [f[plain]], [tm[plain, 0]]
    out, what, ask = [], [], []
    for k in np.setdiff1d(np.arange(len(f)), plain):
        T = [int(i) for i in f[k]]
        own = [int(m[i]) if free[i] else None for i in T]
        kinds = {o for o in own if o is not None}
        if len(kinds) <= 1:
            out.append(T)
            what.append(kinds.pop() if kinds else -1)
            if what[-1] < 0:
                ask.append(len(out) - 1)
        elif None in own:
            r = own.index(None)
            c, p, q = T[r], T[(r + 1) % 3], T[(r + 2) % 3]
            y = X(p, q)
            out += [[c, p, y], [c, y, q]]
            what += [own[(r + 1) % 3], own[(r + 2) % 3]]
        elif len(kinds) == 2:
            r = next(r for r in range(3) if own.count(own[r]) == 1)
            c, p, q = T[r], T[(r + 1) % 3], T[(r + 2) % 3]
            y, z = X(c, p), X(q, c)
            out += [[c, y, z], [y, p, q], [y, q, z]]
            what += [own[r], own[(r + 1) % 3], own[(r + 1) % 3]]
        else:
            # three meeting in one triangle: each its own corner
            o = len(v) + len(pts)
            pts.append(v[T].mean(0))
            for r in range(3):
                c, p, q = T[r], T[(r + 1) % 3], T[(r + 2) % 3]
                out += [[c, X(c, p), o], [c, o, X(q, c)]]
                what += [own[r]] * 2
    v = np.concatenate([v, np.array(pts).reshape(-1, 3)])
    if ask:
        # (all three on the line: whichever its middle is)
        for k, w in zip(ask, at(v[np.array([out[k] for k in ask])].mean(1))):
            what[k] = int(w)
    f = np.concatenate(tris + [np.array(out).reshape(-1, 3)])
    fm = np.concatenate(mats + [np.array(what)])
    keep = norm(np.cross(v[f[:, 1]] - v[f[:, 0]], v[f[:, 2]] - v[f[:, 0]])) > 1e-12
    f, fm = f[keep], fm[keep]
    # a point of its own for each material that meets there
    pair, back = np.unique(np.stack([f.reshape(-1), np.repeat(fm, 3)], 1), axis=0, return_inverse=True)
    return v[pair[:, 0]], back.reshape(-1, 3), pair[:, 1].astype(m.dtype)


def in_parallel(fn, n):
    """[fn(0) .. fn(n - 1)], worked out side by side on the machine's cores
    (each garment is independent of the others, so the result's the same)."""
    global _job
    cores = min(os.cpu_count() or 1, n)
    if cores < 2 or 'fork' not in mp.get_all_start_methods():
        return [fn(k) for k in range(n)]
    _job = fn
    with mp.get_context('fork').Pool(cores) as pool:
        return pool.map(_run_job, range(n), chunksize=1)


def _run_job(k):
    return _job(k)


def load_parts(out_dir):
    """The surfaces in the file already there: {garment: (points, triangles)}."""
    with open(os.path.join(out_dir, 'runner.json')) as fh:
        meta = json.load(fh)
    with open(os.path.join(out_dir, 'runner.bin'), 'rb') as fh:
        buf = fh.read()
    L = meta['layout']
    P = np.frombuffer(buf, '<f4', L['position']['length'], L['position']['offset']).reshape(-1, 3).astype(np.float64)
    F = np.frombuffer(buf, '<u2' if meta['indexType'] == 'u16' else '<u4', L['index']['length'], L['index']['offset']).reshape(-1, 3).astype(np.int64)
    out = {}
    for p in meta['parts']:
        a, b = p['start'], p['start'] + p['count']
        out[p['name']] = (P[a:b], F[(F[:, 0] >= a) & (F[:, 0] < b)] - a)
    return out


def export(garments, out_dir, mat_ids, rig, label='runner', script='build.py'):
    """Mesh every garment, skin it, and write <out_dir>/runner.json + runner.bin
    (the skeleton is whatever bone() has registered). With names of garments
    on the command line only those are sculpted afresh, and the rest taken as
    they are in the file already there (quicker, while working on one)."""
    t0 = time.time()
    kept = load_parts(out_dir) if sys.argv[1:] else {}
    P, N, F, M, D, SI, SW, parts = [], [], [], [], [], [], [], []
    spans, owns = [], []
    base = 0

    def sculpt(k):
        g = garments[k]
        t1 = time.time()
        if g.name in kept and g.name not in sys.argv[1:] and hasattr(g, 'field') and not hasattr(g, 'add'):
            v, f = kept[g.name]
            # (joined up again where materials meet: see cut_materials)
            v, back = np.unique(v, axis=0, return_inverse=True)
            f = back.reshape(-1)[f]
            n = gradient(g.field, v)
        else:
            v, n, f = polygonise(g)
        mat, parts = np.full(len(v), g.mat), getattr(g, 'parts', None)
        if (g.mats or parts is not None) and hasattr(g, 'lo'):
            v, f, side = cut_materials(g, v, f)
            n = gradient(g.field, v)
            mat = np.full(len(v), g.mat) if parts is not None else side
        si, sw, own = skin_weights(g, v)
        if g.mats and not hasattr(g, 'lo'):
            mat = g.mats(v, n, own)
        det = g.details(v, n, own) if g.details else np.zeros((len(v), 4))
        if parts is not None:
            det[:, parts] = side
        if hasattr(g, 'add'):
            # (what's laid over it, meshed by hand: laces - points, normals,
            # triangles, details)
            v2, n2, f2, det2 = g.add
            si2, sw2, own2 = skin_weights(g, v2)
            f = np.concatenate([f, f2 + len(v)])
            v, n, det = np.concatenate([v, v2]), np.concatenate([n, n2]), np.concatenate([det, det2])
            si, sw, own = np.concatenate([si, si2]), np.concatenate([sw, sw2]), np.concatenate([own, own2])
            mat = np.concatenate([mat, np.full(len(v2), g.mat)])
        return v, n, f, si, sw, own, det, mat, time.time() - t1

    for g, (v, n, f, si, sw, own, det, mat, took) in zip(garments, in_parallel(sculpt, len(garments))):
        P.append(v), N.append(n), F.append(f + base), M.append(mat), D.append(det), SI.append(si), SW.append(sw)
        # (what's laid over it is a part of its own, more finely inked)
        extra = len(g.add[0]) if hasattr(g, 'add') else 0
        parts.append(dict(name=g.name, start=int(base), count=int(len(v)) - extra, outline=g.outline))
        if extra:
            parts.append(dict(name=g.name + '+', start=int(base) + int(len(v)) - extra, count=extra, outline=g.outline * 0.45))
        spans.append((base, base + len(v))), owns.append(own)
        base += len(v)
        print(f'  {g.name:7s} {len(v):6d} verts {len(f):6d} tris  {took:5.1f}s')
    P, N, F = np.concatenate(P), np.concatenate(N), np.concatenate(F)
    M, D, SI, SW = np.concatenate(M), np.concatenate(D), np.concatenate(SI), np.concatenate(SW)
    t1 = time.time()
    S = bake_shade(garments, spans, P, N, owns)
    # (a garment may ask to be lit as if it were rounder than it's sculpted -
    # a face, so its nose and cheeks don't break the light into hard shapes:
    # g.relight, normals from (points, normals); its shade above is its own)
    for g, (a, b) in zip(garments, spans):
        if getattr(g, 'relight', None):
            n = g.relight(P[a:b], N[a:b])
            N[a:b] = n / np.maximum(norm(n), 1e-9)[:, None]
    print(f'  shade baked  {time.time() - t1:5.1f}s')
    nv, nt = len(P), len(F)
    index_type = 'u16' if nv < 65536 else 'u32'
    # (rounded far finer than anyone could see - positions to a sixteenth of a
    # millimetre - so what's left packs small: see preload.py's gzip)
    snap = lambda x, k: np.round(x * k) / k
    blobs = [
        ('position', snap(P, 16384).astype('<f4')),
        ('normal', np.clip(np.round(N * 1023) * 32, -32736, 32736).astype('<i2')),
        ('detail', snap(D, 32768).astype('<f4')),
        ('material', M.astype(np.uint8)),
        ('skinIndex', SI),
        ('skinWeight', SW),
        ('shade', S),
        ('index', F.astype('<u2' if index_type == 'u16' else '<u4')),
    ]
    layout, buf = {}, bytearray()
    for name, arr in blobs:
        while len(buf) % 4:
            buf.append(0)
        layout[name] = dict(offset=len(buf), length=int(arr.size))
        buf += arr.tobytes()
    meta = dict(
        note=f'Generated by tools/runner/{script} - do not edit by hand.',
        vertices=nv, triangles=nt, indexType=index_type, layout=layout, parts=parts, materials=mat_ids,
        bones=[dict(name=b['name'], parent=b['parent'], p=[round(x, 6) for x in b['p']], q=[round(x, 7) for x in b['q']]) for b in BONES],
        rig=rig,
    )
    os.makedirs(out_dir, exist_ok=True)
    with open(os.path.join(out_dir, 'runner.bin'), 'wb') as fh:
        fh.write(buf)
    with open(os.path.join(out_dir, 'runner.json'), 'w') as fh:
        json.dump(meta, fh, separators=(',', ':'))
    print(f'{label}: {nv} vertices, {nt} triangles, {len(buf) / 1024:.0f} KB, {len(BONES)} bones, {time.time() - t0:.1f}s')


def build():
    build_rig()
    J = stretch_rig()
    refresh_world()
    for H in make_hands().values():
        H.add_bones()
    garments = [stretched(g) for g in (g_head(), g_hair(), g_tee(), g_jacket(), g_shorts(), g_legs(), g_boots(), g_hood(), g_pouch())]
    garments[7:7] = [g_hand(s, L) for s, L in SIDES]
    knee, ankle = HIP_JOINT[1] - THIGH, HIP_JOINT[1] - THIGH - SHIN
    r5 = lambda x: round(float(x), 5)
    collar = dict(COLLAR, c=[r5(x) for x in stretch_p(COLLAR['c'])])
    hood = dict(HOOD, top=r5(sy(HOOD['top'])), mid=r5(sy(HOOD['mid'])), tip=r5(sy(HOOD['tip'])))
    rig = dict(
        hipY=r5(sy(HIP_Y)), hipJoint=[HIP_JOINT[0], r5(sy(HIP_JOINT[1]))], thigh=r5(sy(HIP_JOINT[1]) - sy(knee)), shin=r5(sy(knee) - sy(ankle)),
        toe=list(TOE), chestY=r5(sy(CHEST_Y)), headY=r5(sy(HEAD_Y)),
        shoulder=[SHOULDER[0], r5(sy(SHOULDER[1]))], upperArm=r5(np.linalg.norm(J['foreL'] - J['armL'])), forearm=r5(np.linalg.norm(J['handL'] - J['foreL'])),
        armRest=r5(math.atan2(abs(J['foreR'][0] - J['armR'][0]), J['armR'][1] - J['foreR'][1])),
        collar=collar, hood=hood, cloth=stretch_colliders(cloth_colliders()), pouch=[r5(x) for x in J['pouch']], pouchLid=[r5(x) for x in J['pouchLid'] - J['pouch']],
        hair=[dict(name=k, dir=list(v / np.linalg.norm(v))) for k, v in HAIR_BONES.items()],
        sockY=r5(sy(SOCK_Y)), shortsHem=r5(sy(SHORTS_HEM)), bootX=BOOT_X, torsoSeams=list(TORSO_SEAMS), sleeveSeams=list(SLEEVE_SEAMS), cuffU=CUFF_U,
        # sculpt height -> stretched height, for what the game lays out by
        # the sculpt's heights (the cape's drape: outfit.js)
        stretch=[[r5(y), r5(sy(y))] for y in np.arange(0, 2.0001, 0.02)],
        hands=[HANDS['L'].rig(), HANDS['R'].rig()],
    )
    print(f'  stretched: hip joint {HIP_JOINT[1]} -> {rig["hipJoint"][1]} m, thigh {THIGH} -> {rig["thigh"]}, shin {SHIN} -> {rig["shin"]}, shoulder {SHOULDER[1]} -> {rig["shoulder"][1]}')
    export(garments, OUT, MAT, rig)


if __name__ == '__main__':
    # (hands.py imports this module as `build`: let it find this one, not
    # load a second copy with a skeleton of its own)
    sys.modules.setdefault('build', sys.modules['__main__'])
    build()
