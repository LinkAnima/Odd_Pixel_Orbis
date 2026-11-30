import maya.cmds as cmds
import maya.api.OpenMaya as om


class QuadPolySphereGenerator:
    def __init__(self):
        self.window_name = "QuadPolySphereGeneratorWindow"

    # ---------------------------------------------------------
    # UI
    # ---------------------------------------------------------

    def build_ui(self):
        if cmds.window(self.window_name, exists=True):
            cmds.deleteUI(self.window_name)

        self.window = cmds.window(
            self.window_name,
            title="Quad Poly Sphere Generator",
            widthHeight=(400, 480),
            sizeable=True,
        )

        cmds.scrollLayout(
            horizontalScrollBarThickness=0,
            verticalScrollBarThickness=12,
            childResizable=True,
        )
        cmds.columnLayout(adjustableColumn=True, rowSpacing=8, columnOffset=("both", 10))

        # --- Geometry ---
        cmds.frameLayout(label="Geometry", labelAlign="left", collapsable=False,
                         marginWidth=8, marginHeight=8)
        cmds.columnLayout(adjustableColumn=True, rowSpacing=6)

        cmds.text(label="Subdivision Level:", align="left")
        self.subdiv_input = cmds.intSliderGrp(
            field=True, minValue=1, maxValue=8,
            fieldMinValue=1, fieldMaxValue=8, value=2, step=1,
            label="", columnWidth=[(1, 1), (2, 100), (3, 180)],
            annotation="Number of subdivision iterations for topology",
        )

        cmds.text(label="Sphere Radius:", align="left")
        self.radius_input = cmds.floatFieldGrp(
            label="R:", value1=1.0, columnWidth2=(30, 100)
        )

        self.triangulate_check = cmds.checkBox(
            label="Triangulate Mesh", value=False,
            annotation="Convert all quads to triangles.")
        self.hard_edge_check = cmds.checkBox(
            label="Apply Hard Edge", value=False,
            annotation="Make all edges hard (faceted look). Unchecked = smooth shading.")

        cmds.setParent("..")
        cmds.setParent("..")

        # --- UV ---
        cmds.separator(height=6, style="in")
        cmds.frameLayout(label="UV Settings", labelAlign="left", collapsable=False,
                         marginWidth=8, marginHeight=8)
        cmds.columnLayout(adjustableColumn=True, rowSpacing=6)

        self.pack_check = cmds.checkBox(
            label="Pack UV Shells", value=True,
            annotation="If checked, packs UVs into 0-1 space.")
        cmds.text(label="UV Set Name:", align="left")
        self.uv_set_input = cmds.textField(
            text="uvSet1", annotation="Name of the UV set to create/use.")

        cmds.setParent("..")
        cmds.setParent("..")

        # --- Naming ---
        cmds.separator(height=6, style="in")
        cmds.frameLayout(label="Naming", labelAlign="left", collapsable=False,
                         marginWidth=8, marginHeight=8)
        cmds.columnLayout(adjustableColumn=True, rowSpacing=6)

        cmds.text(label="Prefix:", align="left")
        self.prefix_input = cmds.textField(
            text="qPolySphere", annotation="Prefix for the generated object.")

        cmds.setParent("..")
        cmds.setParent("..")

        # --- Action ---
        cmds.separator(height=10, style="in")
        cmds.button(
            label="Generate Quad Sphere", height=45, command=self.execute,
            backgroundColor=(242 / 255.0, 115 / 255.0, 30 / 255.0),  # #f2731e
            annotation="Generate the quad poly sphere with exact spherical projection.")

        cmds.setParent("..")
        cmds.setParent("..")
        cmds.showWindow(self.window)

    # ---------------------------------------------------------
    # Utilities
    # ---------------------------------------------------------

    def _get_next_index(self, prefix):
        index = 1
        while cmds.objExists(f"{prefix}{index}"):
            index += 1
        return index

    def _show_error(self, message):
        cmds.warning(message)

    def _get_shape(self, transform):
        shapes = cmds.listRelatives(transform, shapes=True, noIntermediate=True, type="mesh")
        if not shapes:
            raise RuntimeError(f"No mesh shape found under '{transform}'.")
        return shapes[0]

    def _mesh_fn(self, node):
        sel = om.MSelectionList()
        sel.add(node)
        dag = sel.getDagPath(0)
        dag.extendToShape()
        return om.MFnMesh(dag)

    # ---------------------------------------------------------
    # UVs
    # ---------------------------------------------------------

    def _ensure_uv_set(self, shape, uv_set_name):
        existing = cmds.polyUVSet(shape, query=True, allUVSets=True) or []
        if uv_set_name not in existing:
            cmds.polyUVSet(shape, create=True, uvSet=uv_set_name)
            print(f"Created UV set: {uv_set_name}")
        cmds.polyUVSet(shape, currentUVSet=True, uvSet=uv_set_name)

    def _unwrap_uvs(self, shape, uv_set_name):
        """Automatic projection on the base cube (before subdivision)."""
        self._ensure_uv_set(shape, uv_set_name)
        try:
            cmds.polyAutoProjection(
                f"{shape}.f[*]",
                lm=0, pb=0, ibd=1, cm=0, l=0, sc=1, o=1, p=6, ps=0.2, ws=0,
                uvSetName=uv_set_name,
            )
            print(f"UVs projected onto: {uv_set_name}")
        except Exception as exc:
            raise RuntimeError(f"Automatic UV projection failed: {exc}")

    def _layout_uvs(self, shape, do_pack, uv_set_name):
        if not do_pack:
            print("Pack UV Shells disabled: skipping UV layout.")
            return
        try:
            cmds.polyLayoutUV(
                f"{shape}.f[*]", layout=2, scale=1.0, uvSetName=uv_set_name
            )
            print(f"UVs packed in set: {uv_set_name}")
        except Exception as exc:
            cmds.warning(f"UV layout failed: {exc}. Continuing.")

    # ---------------------------------------------------------
    # Topology
    # ---------------------------------------------------------

    def _subdivide(self, transform, levels):
        for level in range(levels):
            shape = self._get_shape(transform)
            cmds.polySmooth(shape, dv=1)
            print(f"Subdivision level {level + 1}/{levels} applied.")

    def _triangulate(self, transform):
        shape = self._get_shape(transform)
        cmds.polyTriangulate(shape, ch=False)
        print("Mesh triangulated.")

    def _set_edge_hardness(self, transform, hard):
        shape = self._get_shape(transform)
        # angle=0 -> all edges hard, angle=180 -> all edges soft
        cmds.polySoftEdge(f"{shape}.e[*]", angle=0 if hard else 180, ch=False)
        print("Hard edges applied." if hard else "Soft edges applied.")

    # ---------------------------------------------------------
    # Spherical projection (OpenMaya, world space)
    # ---------------------------------------------------------

    def _project_vertices_to_sphere(self, transform, center, radius):
        """P_new = C + R * normalize(P - C), applied to every vertex."""
        fn = self._mesh_fn(transform)
        points = fn.getPoints(om.MSpace.kWorld)
        if len(points) == 0:
            raise RuntimeError("No vertices found to project.")

        c = om.MVector(*center)
        for i, p in enumerate(points):
            d = om.MVector(p.x, p.y, p.z) - c
            if d.length() < 1e-8:
                d = om.MVector(1.0, 0.0, 0.0)  # deterministic fallback
            else:
                d.normalize()
            q = c + d * radius
            points[i] = om.MPoint(q.x, q.y, q.z)

        fn.setPoints(points, om.MSpace.kWorld)
        fn.updateSurface()

    def _validate_sphere_projection(self, transform, center, radius):
        """Returns (is_valid, max_error). Tolerance is relative to radius
        because Maya stores points as 32-bit floats."""
        fn = self._mesh_fn(transform)
        points = fn.getPoints(om.MSpace.kWorld)
        if len(points) == 0:
            return False, float("inf")

        c = om.MVector(*center)
        max_err = 0.0
        for p in points:
            dist = (om.MVector(p.x, p.y, p.z) - c).length()
            max_err = max(max_err, abs(dist - radius))

        tolerance = max(1e-6, radius * 1e-5)
        return max_err <= tolerance, max_err

    # ---------------------------------------------------------
    # Main
    # ---------------------------------------------------------

    def execute(self, *args):
        subdiv_level = cmds.intSliderGrp(self.subdiv_input, query=True, value=True)
        do_pack = cmds.checkBox(self.pack_check, query=True, value=True)
        do_triangulate = cmds.checkBox(self.triangulate_check, query=True, value=True)
        do_hard_edge = cmds.checkBox(self.hard_edge_check, query=True, value=True)
        radius = cmds.floatFieldGrp(self.radius_input, query=True, value1=True)
        uv_set_name = cmds.textField(self.uv_set_input, query=True, text=True).strip()
        prefix = cmds.textField(self.prefix_input, query=True, text=True).strip()

        if not uv_set_name:
            self._show_error("UV Set Name cannot be empty.")
            return
        if not prefix:
            self._show_error("Naming Prefix cannot be empty.")
            return
        if radius <= 0:
            self._show_error("Radius must be positive.")
            return

        sphere_center = [0.0, 0.0, 0.0]
        chunk_opened = False
        current = None  # tracks the object's current name for cleanup

        try:
            cmds.undoInfo(openChunk=True, chunkName="Quad Poly Sphere Generate")
            chunk_opened = True

            # 1. Base cube
            current = cmds.polyCube(width=2.0, height=2.0, depth=2.0,
                                    subdivisionsX=1, subdivisionsY=1, subdivisionsZ=1)[0]
            cube_shape = self._get_shape(current)

            # 2-3. UVs on the base cube
            self._unwrap_uvs(cube_shape, uv_set_name)
            self._layout_uvs(cube_shape, do_pack, uv_set_name)

            # 4. Subdivide, then bake history so we edit clean geometry
            self._subdivide(current, subdiv_level)
            cmds.delete(current, constructionHistory=True)

            # 5. Project to sphere
            self._project_vertices_to_sphere(current, sphere_center, radius)

            # 6. Validate
            ok, err = self._validate_sphere_projection(current, sphere_center, radius)
            if not ok:
                raise RuntimeError(f"Validation failed: max radius deviation {err}.")
            print(f"Validation passed. Max radius error: {err:.8f}")

            # 7. Optional triangulate (connectivity only)
            if do_triangulate:
                self._triangulate(current)

            # 8. Edge hardness
            self._set_edge_hardness(current, do_hard_edge)

            # 9-10. Freeze + clean history
            cmds.makeIdentity(current, apply=True, t=True, r=True, s=True)
            cmds.delete(current, constructionHistory=True)

            # 11. Rename
            num = self._get_next_index(prefix)
            current = cmds.rename(current, f"{prefix}{num}")
            shape_name = cmds.rename(self._get_shape(current), f"{prefix}Shape{num}")

            # Final validation (use the NEW names)
            ok, err = self._validate_sphere_projection(current, sphere_center, radius)
            if not ok:
                raise RuntimeError(f"Post-cleanup validation failed. Max error: {err}")

            cmds.select(current)

            print("--------------------------------")
            print(f"Success: {current}")
            print(f"Shape:   {shape_name}")
            print(f"UV Set:  {uv_set_name}")
            print(f"Subdiv:  {subdiv_level}")
            print(f"Radius:  {radius}")
            print(f"Max Err: {err:.8f}")
            print(f"Triang:  {do_triangulate}")
            print(f"PackUV:  {do_pack}")
            print(f"HardE:   {do_hard_edge}")
            print("--------------------------------")

        except Exception as exc:
            import traceback
            traceback.print_exc()
            self._show_error(f"Generation Failed: {exc}")
            if current and cmds.objExists(current):
                try:
                    cmds.delete(current)
                except Exception:
                    pass

        finally:
            if chunk_opened:
                cmds.undoInfo(closeChunk=True)


if __name__ == "__main__":
    try:
        tool = QuadPolySphereGenerator()
        tool.build_ui()
    except Exception as exc:
        import traceback
        traceback.print_exc()
        print(f"Failed to launch UI: {exc}")
