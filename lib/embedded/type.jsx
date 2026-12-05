// Native editable type, adapted from this workspace owner's photoshop-mcp-2026-pro design tools.
// Document binding, preference restoration and history rollback belong to pswbRun/pswbAgentApply.
function pswbTypeStep(doc, name, args) {
    var create = name === 'photoshop_create_text_advanced';
    if (!create && name !== 'photoshop_edit_text_advanced') pswbError('photoshop_agent_tool','无法识别此文字工具。');
    if (args.font !== undefined) {
        // The basic text tools also accept family-name matches; these tools promise an exact face.
        var found = false;
        for (var f = 0; f < app.fonts.length; f++) {
            if (app.fonts[f].postScriptName === args.font) { found = true; break; }
        }
        if (!found) pswbError('photoshop_agent_font','未安装指定的 PostScript 字体：' + args.font);
    }
    var layer;
    if (create) {
        layer = doc.artLayers.add();
        layer.kind = LayerKind.TEXT;
    } else {
        pswbSelectLayer(args.layer_id);
        layer = doc.activeLayer;
        if (layer.id !== args.layer_id || layer.typename !== 'ArtLayer' || layer.kind !== LayerKind.TEXT) {
            pswbError('photoshop_text_layer','指定图层不是可编辑的文字图层。');
        }
    }
    var item = layer.textItem;
    if (args.box_px) {
        if (item.kind !== TextType.PARAGRAPHTEXT) item.kind = TextType.PARAGRAPHTEXT;
        item.width = pswbPx(args.box_px[0]);
        item.height = pswbPx(args.box_px[1]);
    } else if (create) {
        item.kind = TextType.POINTTEXT;
    }
    if (args.font !== undefined) item.font = args.font;
    if (args.text !== undefined) item.contents = args.text.replace(/\r?\n/g,'\r');
    if (args.size_pt !== undefined) item.size = UnitValue(args.size_pt,'pt');
    if (args.color_rgb) item.color = pswbColor(args.color_rgb);
    if (args.position_px) item.position = [pswbPx(args.position_px[0]),pswbPx(args.position_px[1])];
    if (args.tracking !== undefined) item.tracking = args.tracking;
    if (args.leading_pt !== undefined) {
        item.useAutoLeading = false;
        item.leading = UnitValue(args.leading_pt,'pt');
    }
    if (args.justification !== undefined) item.justification = Justification[args.justification];
    if (args.faux_bold !== undefined) item.fauxBold = args.faux_bold;
    if (args.faux_italic !== undefined) item.fauxItalic = args.faux_italic;
    if (args.name !== undefined) layer.name = args.name;
    var style = {contents:item.contents, font:item.font, size_pt:item.size.as('pt'), kind:String(item.kind),
        position_px:[item.position[0].as('px'),item.position[1].as('px')], justification:String(item.justification)};
    if (item.kind === TextType.PARAGRAPHTEXT) style.box_px = [item.width.as('px'),item.height.as('px')];
    // Photoshop may expose mixed character styles on an existing text layer.
    try { var rgb = item.color.rgb; style.color_rgb = [rgb.red,rgb.green,rgb.blue]; } catch (mixedColor) {}
    return pswbTypeReceipt(layer,args,{name:name, id:layer.id, layerId:layer.id, layerName:layer.name, text:style});
}
