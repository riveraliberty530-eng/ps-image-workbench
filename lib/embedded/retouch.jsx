// These fixed operations run inside the workbench's pinned Photoshop history transaction.
function pswbRetouchLayerRef(id) {
    var ref = new ActionReference();
    ref.putIdentifier(pswbId('layer'), id);
    return ref;
}

function pswbRetouchCurves(doc, args) {
    var adjustments = new ActionList(), seen = {};
    var channelCode = {composite:'Cmps',red:'Rd  ',green:'Grn ',blue:'Bl  '};
    for (var i = 0; i < args.channels.length; i++) {
        var curve = args.channels[i], points = curve.points, last = -1;
        if (seen[curve.channel]) pswbError('photoshop_curves','同一通道只能提供一条曲线。');
        seen[curve.channel] = true;
        if (curve.channel !== 'composite' && doc.mode !== DocumentMode.RGB) {
            pswbError('photoshop_curves','调整红绿蓝通道需要 RGB 文档。');
        }
        var ref = new ActionReference(), entry = new ActionDescriptor(), knots = new ActionList();
        ref.putEnumerated(pswbChar('Chnl'), pswbChar('Chnl'), pswbChar(channelCode[curve.channel]));
        entry.putReference(pswbChar('Chnl'), ref);
        for (var k = 0; k < points.length; k++) {
            if (points[k][0] <= last) pswbError('photoshop_curves','曲线控制点的输入坐标必须严格递增。');
            last = points[k][0];
            var knot = new ActionDescriptor();
            knot.putDouble(pswbChar('Hrzn'), points[k][0]);
            knot.putDouble(pswbChar('Vrtc'), points[k][1]);
            knots.putObject(pswbChar('Pnt '), knot);
        }
        entry.putList(pswbChar('Crv '), knots);
        adjustments.putObject(pswbChar('CrvA'), entry);
    }
    var details = new ActionDescriptor(), initial = new ActionDescriptor();
    initial.putEnumerated(pswbId('presetKind'), pswbId('presetKindType'), pswbId('presetKindDefault'));
    details.putObject(pswbChar('Type'), pswbChar('Crvs'), initial);
    var layer = pswbAgentMake(doc, 'adjustmentLayer', details);
    var target = new ActionReference(), update = new ActionDescriptor(), custom = new ActionDescriptor();
    target.putEnumerated(pswbChar('AdjL'), pswbChar('Ordn'), pswbChar('Trgt'));
    update.putReference(pswbChar('null'), target);
    custom.putEnumerated(pswbId('presetKind'), pswbId('presetKindType'), pswbId('presetKindCustom'));
    custom.putList(pswbChar('Adjs'), adjustments);
    update.putObject(pswbChar('T   '), pswbChar('Crvs'), custom);
    executeAction(pswbChar('setd'), update, DialogModes.NO);
    layer.name = args.name;
    return {layerId:layer.id, layerName:String(layer.name), channels:args.channels.length};
}

function pswbRetouchMask(doc, args) {
    if (!pswbHasMask(args.layer_id)) pswbError('photoshop_missing_mask','指定图层没有像素蒙版。');
    var values = new ActionDescriptor(), change = new ActionDescriptor(), ref = pswbRetouchLayerRef(args.layer_id);
    if (args.density_percent !== undefined) values.putUnitDouble(pswbId('userMaskDensity'), pswbChar('#Prc'), args.density_percent);
    if (args.feather_px !== undefined) values.putUnitDouble(pswbId('userMaskFeather'), pswbChar('#Pxl'), args.feather_px);
    if (args.enabled !== undefined) values.putBoolean(pswbId('userMaskEnabled'), args.enabled);
    if (args.linked !== undefined) values.putBoolean(pswbId('userMaskLinked'), args.linked);
    if (values.count) {
        change.putReference(pswbChar('null'), ref);
        change.putObject(pswbChar('T   '), pswbChar('Lyr '), values);
        executeAction(pswbChar('setd'), change, DialogModes.NO);
    }
    var actual = executeActionGet(ref);
    return {layerId:args.layer_id, density_percent:actual.getInteger(pswbId('userMaskDensity')) * 100 / 255,
        feather_px:actual.getUnitDoubleValue(pswbId('userMaskFeather')), enabled:actual.getBoolean(pswbId('userMaskEnabled')),
        linked:actual.getBoolean(pswbId('userMaskLinked'))};
}

function pswbRetouchFilter(doc, args) {
    var eventCode, params = new ActionDescriptor();
    if (args.filter === 'motionBlur') {
        if (args.distance_px === undefined) pswbError('photoshop_agent_filter','动感模糊需要 distance_px。');
        eventCode = 'MtnB';
        var angle = Math.round(args.angle_deg || 0) % 180;
        params.putInteger(pswbChar('Angl'), angle > 90 ? angle - 180 : angle < -90 ? angle + 180 : angle);
        params.putUnitDouble(pswbChar('Dstn'), pswbChar('#Pxl'), args.distance_px);
    } else {
        if (args.radius_px === undefined) pswbError('photoshop_agent_filter','这个滤镜需要 radius_px。');
        params.putUnitDouble(pswbChar('Rds '), pswbChar('#Pxl'), args.radius_px);
        eventCode = args.filter === 'gaussianBlur' ? 'GsnB' : args.filter === 'highPass' ? 'HghP' : 'UnsM';
        if (args.filter === 'unsharpMask') {
            if (args.amount_percent === undefined) pswbError('photoshop_agent_filter','USM 锐化需要 amount_percent。');
            params.putUnitDouble(pswbChar('Amnt'), pswbChar('#Prc'), args.amount_percent);
            params.putInteger(pswbChar('Thsh'), args.threshold || 0);
        }
    }
    pswbSelectLayer(args.layer_id);
    var source = doc.activeLayer, copy = source.duplicate();
    pswbSelectLayer(copy.id);
    if (copy.typename !== 'ArtLayer' || copy.kind !== LayerKind.SMARTOBJECT) {
        executeAction(pswbId('newPlacedLayer'), undefined, DialogModes.NO);
    }
    var smart = doc.activeLayer;
    if (smart.kind !== LayerKind.SMARTOBJECT || smart.id === source.id) {
        pswbError('photoshop_agent_filter','无法建立可编辑的智能对象副本。');
    }
    smart.name = args.name || source.name + ' · ' + args.filter;
    executeAction(pswbChar(eventCode), params, DialogModes.NO);
    return {layerId:smart.id, layerName:String(smart.name), sourceLayerId:source.id, filter:args.filter};
}

function pswbRetouchDifference(lowId, sixteen) {
    var source = new ActionReference(), calculation = new ActionDescriptor(), command = new ActionDescriptor();
    source.putEnumerated(pswbChar('Chnl'), pswbChar('Chnl'), pswbChar('RGB '));
    source.putIdentifier(pswbChar('Lyr '), lowId);
    calculation.putReference(pswbChar('T   '), source);
    calculation.putBoolean(pswbChar('Invr'), sixteen);
    calculation.putEnumerated(pswbChar('Clcl'), pswbChar('Clcn'), pswbChar(sixteen ? 'Add ' : 'Sbtr'));
    calculation.putDouble(pswbChar('Scl '), 2);
    calculation.putInteger(pswbChar('Ofst'), sixteen ? 0 : 128);
    command.putObject(pswbChar('With'), pswbChar('Clcl'), calculation);
    executeAction(pswbChar('AppI'), command, DialogModes.NO);
}

function pswbRetouchHasTransparency(doc) {
    var alpha = new ActionReference(), selection = new ActionReference(), load = new ActionDescriptor();
    selection.putProperty(pswbChar('Chnl'), pswbChar('fsel'));
    alpha.putEnumerated(pswbChar('Chnl'), pswbChar('Chnl'), pswbChar('Trsp'));
    load.putReference(pswbChar('null'), selection);
    load.putReference(pswbChar('T   '), alpha);
    executeAction(pswbChar('setd'), load, DialogModes.NO);
    if (!pswbSelection(doc)) return true;
    doc.selection.invert();
    var transparent = Boolean(pswbSelection(doc));
    if (transparent) doc.selection.deselect();
    return transparent;
}

function pswbRetouchFrequency(doc, args) {
    var sixteen = doc.bitsPerChannel === BitsPerChannelType.SIXTEEN;
    if (doc.mode !== DocumentMode.RGB || (!sixteen && doc.bitsPerChannel !== BitsPerChannelType.EIGHT)) {
        pswbError('photoshop_agent_frequency','高低频分离需要 RGB 8 位或 16 位文档。');
    }
    pswbSelectLayer(args.layer_id);
    var source = doc.activeLayer;
    if (source.typename !== 'ArtLayer') pswbError('photoshop_agent_frequency','请选择需要分频的图像图层。');
    var backup = null, group, low, high;
    var needsReview = !source.visible || source.opacity !== 100 || source.fillOpacity !== 100 ||
        source.blendMode !== BlendMode.NORMAL || source.grouped;
    if (pswbSelection(doc)) {
        backup = doc.channels.add();
        doc.selection.store(backup);
    }
    try {
        if (backup) doc.selection.deselect();
        doc.activeChannels = doc.componentChannels;
        group = source.parent.layerSets.add();
        group.move(source, ElementPlacement.PLACEBEFORE);
        group.name = args.name || source.name + ' · 高低频';
        group.blendMode = BlendMode.NORMAL;
        // Render just the copy so editable text, masks and Smart Object contents in the source survive.
        var renderGroup = group.layerSets.add();
        var duplicate = source.duplicate(renderGroup, ElementPlacement.INSIDE);
        duplicate.visible = true;
        if (duplicate.grouped) duplicate.grouped = false;
        low = renderGroup.merge();
        low.name = '低频 · 色调';
        high = low.duplicate(low, ElementPlacement.PLACEBEFORE);
        high.name = '高频 · 纹理';
        pswbSelectLayer(low.id);
        doc.activeChannels = doc.componentChannels;
        // Check unfiltered rendered pixels. Stacking a translucent layer over itself changes the composite.
        if (!source.isBackgroundLayer && pswbRetouchHasTransparency(doc)) needsReview = true;
        doc.activeLayer.applyGaussianBlur(args.radius_px);
        pswbSelectLayer(high.id);
        pswbRetouchDifference(low.id, sixteen);
        high.blendMode = BlendMode.LINEARLIGHT;
        group.visible = !needsReview;
    } finally {
        if (backup) {
            doc.selection.load(backup);
            backup.remove();
        }
    }
    return {layerId:high.id, groupId:group.id, lowLayerId:low.id, highLayerId:high.id, sourceLayerId:source.id,
        bits:sixteen ? 16 : 8, groupVisible:group.visible,
        message:needsReview ? '已建立高低频组。源层有透明区域、特殊混合或可见性设置，组默认隐藏。可切换组检查边缘及混合效果。' :
            '已建立高低频组，可分别调整低频色调与高频纹理。'};
}

function pswbRetouchStep(doc, name, args) {
    var result;
    if (name === 'photoshop_create_curves_adjustment') result = pswbRetouchCurves(doc, args);
    else if (name === 'photoshop_set_mask_properties') result = pswbRetouchMask(doc, args);
    else if (name === 'photoshop_apply_smart_filter') result = pswbRetouchFilter(doc, args);
    else if (name === 'photoshop_create_frequency_separation') result = pswbRetouchFrequency(doc, args);
    else pswbError('photoshop_agent_tool','无法识别此修图工具。');
    result.name = name;
    return result;
}
