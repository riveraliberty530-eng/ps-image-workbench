// ES3 functions included in the workbench host's pinned Photoshop transaction.
function pswbGeometryShape(doc, args) {
    var b = args.bounds_px, rgb = args.color_rgb;
    if (!(b[2] > b[0] && b[3] > b[1])) {
        pswbError('photoshop_invalid_bounds', '形状右边必须大于左边，下边必须大于上边。');
    }
    var bounds = new ActionDescriptor(), unit = pswbChar('#Pxl');
    var edges = ['Left', 'Top ', 'Rght', 'Btom'];
    for (var i = 0; i < edges.length; i++) bounds.putUnitDouble(pswbChar(edges[i]), unit, b[i]);
    if (args.shape === 'roundedRectangle') {
        var radius = args.radius_px === undefined ? 12 : args.radius_px;
        bounds.putUnitDouble(pswbChar('Rds '), unit, Math.min(radius, (b[2] - b[0]) / 2, (b[3] - b[1]) / 2));
    }
    var color = new ActionDescriptor();
    color.putDouble(pswbChar('Rd  '), rgb[0]);
    color.putDouble(pswbChar('Grn '), rgb[1]);
    color.putDouble(pswbChar('Bl  '), rgb[2]);
    var brush = new ActionDescriptor(), details = new ActionDescriptor();
    brush.putObject(pswbChar('Clr '), pswbChar('RGBC'), color);
    details.putObject(pswbChar('Type'), pswbId('solidColorLayer'), brush);
    details.putObject(pswbChar('Shp '), pswbChar(args.shape === 'ellipse' ? 'Elps' : 'Rctn'), bounds);
    var layer = pswbAgentMake(doc, 'contentLayer', details);
    layer.name = args.name;
    var reference = new ActionReference();
    reference.putIdentifier(pswbId('layer'), layer.id);
    var evidence = executeActionGet(reference), vector = pswbId('hasVectorMask');
    if (!evidence.hasKey(vector) || !evidence.getBoolean(vector)) {
        pswbError('photoshop_shape_verify', 'Photoshop 未确认形状具有可编辑的矢量蒙版。');
    }
    return {shape:args.shape, bounds_px:b, has_vector_mask:true};
}

function pswbGeometryPath(doc, args) {
    for (var p = 0; p < doc.pathItems.length; p++) {
        if (doc.pathItems[p].name === args.name) pswbError('photoshop_path_exists', '请为新路径选择未使用的名称。');
    }
    // Photoshop consumes bare coordinates for PathPointInfo setters in points.
    var pointsPerPixel = 72 / doc.resolution;
    function asPoints(xy) { return [xy[0] * pointsPerPixel, xy[1] * pointsPerPixel]; }
    var parts = [], count = 0;
    for (var i = 0; i < args.subpaths.length; i++) {
        var part = args.subpaths[i], knots = [];
        for (var j = 0; j < part.points.length; j++) {
            var input = part.points[j], knot = new PathPointInfo();
            knot.kind = input.smooth ? PointKind.SMOOTHPOINT : PointKind.CORNERPOINT;
            knot.anchor = asPoints(input.anchor);
            knot.leftDirection = asPoints(input.left || input.anchor);
            knot.rightDirection = asPoints(input.right || input.anchor);
            knots.push(knot);
        }
        var sub = new SubPathInfo();
        sub.operation = ShapeOperation.SHAPEADD;
        sub.closed = part.closed !== false;
        sub.entireSubPath = knots;
        parts.push(sub);
        count += knots.length;
    }
    var path = doc.pathItems.add(args.name, parts);
    return {pathName:String(path.name), subpaths:path.subPathItems.length, points:count};
}

function pswbGeometryStep(doc, name, args) {
    var result;
    if (name === 'photoshop_create_vector_shape') {
        result = pswbGeometryShape(doc, args);
    } else if (name === 'photoshop_create_bezier_path') {
        result = pswbGeometryPath(doc, args);
    } else if (name === 'photoshop_path_to_selection' || name === 'photoshop_select_polygon') {
        var mode = SelectionType[args.mode || 'REPLACE'], feather = args.feather_px || 0, antialias = args.anti_alias !== false;
        if (name === 'photoshop_path_to_selection') {
            doc.pathItems.getByName(args.name).makeSelection(feather, antialias, mode);
        } else {
            doc.selection.select(args.points, mode, feather, antialias);
        }
        // Intersecting or subtracting can legitimately produce an empty selection.
        result = {selection:pswbSelection(doc)};
    } else if (name === 'photoshop_set_document_guides') {
        var placed = [];
        for (var i = 0; i < args.guides.length; i++) {
            var guide = args.guides[i];
            var nativeGuide = doc.guides.add(Direction[guide.direction], pswbPx(guide.position_px));
            placed.push({direction:guide.direction, position_px:nativeGuide.coordinate.as('px')});
        }
        result = {added:placed.length, guideCount:doc.guides.length, guides:placed};
    } else {
        pswbError('photoshop_agent_tool', '无法识别此几何工具。');
    }
    result.name = name;
    result.layerId = doc.activeLayer.id;
    result.layerName = String(doc.activeLayer.name);
    return result;
}
