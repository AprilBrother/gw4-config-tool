/**
 * load gateways
 */
const fs = require('fs');
const os = require('os');
const path = require('path'), 
    timeoutSignal = require('./timeout-signal.js'),
    fetch = require('node-fetch');
const {ipcRenderer} = require('electron');
const {Bonjour} = require('bonjour-service');
const storage = window.localStorage;

window.KEY_DEFAULT_CONFIG = "__def_conf";

// mDNS (DNS-SD) service type advertised by the gateways: _xbg._tcp
window.MDNS_SERVICE_TYPE = "xbg";
// how long to browse for mDNS devices before falling back to IP polling
window.MDNS_TIMEOUT = 4000;

function configApp(nodeInfo) {
    $("#main").load("./html/index.htm")
}

function clearDevices() {
    $('.sel-gw').html('');
}

var renderDeviceItem = (host, data) => {
    if(data && data.mac && data.hardwareVer && data.hardwareVer.startsWith("4.")) {
        var suffix = data.mac.replace(/:/g, "");
        var item = `<li class="pure-menu-item"><a href="#" data-host="${host}" class="pure-menu-link gw-item">Gateway-${suffix}</a></li>`;
        $('.sel-gw').append(item);
        var filter = $('#gw-mac').val();
        if (filter.length) {
            filter = filter.toUpperCase();
            if (suffix.includes(filter)) {
                item.show();
            } else {
                item.hide();
            }
        }
    }
};

var fetchDeviceInfo = (end_addr, via) => {
    via = via || "IP scan";
    var addr = `http://${end_addr}/info`;
    fetch(addr, {signal: timeoutSignal(5000)})
        .then(res => res.json())
        .then(json => {
            if (json && json.mac)
                console.log(`[${via}] ${end_addr} ${json.mac}`);
            renderDeviceItem(end_addr, json);
        })
        .catch(err => {});
};

var setReloadEnabled = (delay) => {
    setTimeout(function() {
        $(".btn-reload")
            .text("Reload")
            .prop("disabled", false);
    }, delay);
};

var parseIPv4 = (ip) => {
    var parts = (ip || "").split(".");
    if (parts.length !== 4)
        return null;
    var n = 0;
    for (var i = 0; i < 4; i++) {
        var v = parseInt(parts[i], 10);
        if (isNaN(v) || v < 0 || v > 255)
            return null;
        n = (n << 8) + v;
    }
    return n >>> 0;
};

// /24 network address of the given IPv4, or null if it is not a valid address
var segmentOf = (ip) => {
    var n = parseIPv4(ip);
    return n === null ? null : (n & 0xFFFFFF00) >>> 0;
};

var addressOf = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");

var inSegment = (ip, segment) => {
    var n = parseIPv4(ip);
    return n !== null && ((n & 0xFFFFFF00) >>> 0) === segment;
};

// local interface address that can reach the given segment, null if none
var localAddressInSegment = (segment) => {
    var interfaces = os.networkInterfaces();
    for (var name in interfaces) {
        for (var i = 0; i < interfaces[name].length; i++) {
            var e = interfaces[name][i];
            if (e.family === "IPv4" && !e.internal && inSegment(e.address, segment))
                return e.address;
        }
    }
    return null;
};

/**
 * Discover gateways over mDNS (DNS-SD), browsing _<MDNS_SERVICE_TYPE>._tcp.
 * When segment is given (from "Discover IP"), the query is sent only through
 * the local interface on that segment and addresses outside it are ignored.
 * Calls back with the list of IPv4 addresses found; empty if nothing answers
 * before MDNS_TIMEOUT.
 */
var discoverByMdns = (segment, callback) => {
    var bonjour = null,
        timer = null,
        finished = false,
        found = [];

    var finish = () => {
        if (finished)
            return;
        finished = true;
        if (timer)
            clearTimeout(timer);
        try {
            if (bonjour)
                bonjour.destroy();
        } catch (err) {}
        callback(found);
    };

    // mDNS multicast is link-local: to look into the "Discover IP" segment the
    // query has to leave through a local interface attached to that segment.
    var localAddress = null;
    if (segment !== null) {
        localAddress = localAddressInSegment(segment);
        if (!localAddress) {
            console.log("[mDNS] skip, no local interface in", addressOf(segment) + "/24");
            callback(found);
            return;
        }
    }

    try {
        // bind on all addresses so multicast replies are still received, but
        // send/join on the interface that reaches the requested segment
        bonjour = new Bonjour(localAddress ? {interface: localAddress, bind: "0.0.0.0"} : {});
        var browser = bonjour.find({
            type: window.MDNS_SERVICE_TYPE,
            protocol: 'tcp'
        });
        browser.on('up', (service) => {
            (service.addresses || []).forEach((addr) => {
                if (/^\d+\.\d+\.\d+\.\d+$/.test(addr) &&
                    !addr.startsWith("169.254") &&
                    (segment === null || inSegment(addr, segment)) &&
                    found.indexOf(addr) < 0) {
                    found.push(addr);
                }
            });
        });
    } catch (err) {
        console.log("[mDNS] browse failed:", err.message || err);
        finish();
        return;
    }

    timer = setTimeout(finish, window.MDNS_TIMEOUT);
};

function loadGateways(node) {
    clearDevices();
    console.log("[discover] try mDNS first");
    discoverByMdns(segmentOf($('#discover-ip').val()), function(hosts) {
        if (hosts.length) {
            hosts.forEach((host) => fetchDeviceInfo(host, "mDNS"));
            setReloadEnabled(15000);
            return;
        }
        console.log("[discover] no device via mDNS, fallback to IP polling");
        scanGatewaysByIp();
    });
}

function scanGatewaysByIp() {
    console.log("[IP scan] polling local subnets");
    var interfaces=os.networkInterfaces();
    var ips=[];
    for(var intf in interfaces) {
        if(interfaces[intf][0].mac.internal === true)
            continue;

        ips=ips.concat(interfaces[intf].filter(function(e){
            if((e.family === "IPv4") && (e.internal == false) && !e.address.startsWith("169.254")) {
                return true;
            }
            return false;
        }))
    }

    if ($('#discover-ip').val()) {
        ips = [{
            netmask: "255.255.255.0",
            address: $('#discover-ip').val()
        }];
    }

    var prefix;
    ips.forEach(function(e){
        var _start = 0,
            _end = -1,
            mask=0;
        s_mask=e.netmask+".";
        for(var i=0;i<4;i++) {
            _start=_end+1;
            _end=s_mask.indexOf(".",_start);
            mask=(mask<<8)+parseInt(s_mask.substring(_start,_end));
        }
        _start=0;
        _end=-1;
        ip=0;
        s_addr=e.address+".";

        if (!$('#discover-ip').val()) {
            $('#discover-ip').val(e.address);
        }

        for(var i=0;i<4;i++) {
            _start=_end+1;
            _end=s_addr.indexOf(".",_start);
            ip=(ip<<8)+parseInt(s_addr.substring(_start,_end));
        }
        var base=mask & ip;
        ip=base;
        start_addr=(0xFF&(ip>>24)).toString()+"."+(0xFF&(ip>>16))+"."+(0xFF&(ip>>8))+"."+(ip&255);
        console.log(`[IP scan] scanning from ${start_addr} (mask ${e.netmask})`);

        for(;(mask & ip) == base;ip++) {
            end_addr = (0xFF&(ip>>24)).toString() + 
                "." +
                (0xFF&(ip>>16)) +
                "." +
                (0xFF&(ip>>8)) +
                "." + 
                (ip&255);

            fetchDeviceInfo(end_addr, "IP scan");
        }

        setReloadEnabled(15000);
    });
};

window.indexViewModel = {}

var batchUpdate = () => {
    $('.btn-batch-update')
        .text("Updating...")
        .prop("disabled", true);
    $('ul.sel-gw li a').each((i, elt) => {
        var host = $(elt).data('host');
        var url = 'http://' + host + '/update';
        console.log(url);
        fetch(url, {method: 'POST', body: 'update=1'})
            .then(res => res.text())
            .then(body => console.log(body))
    });

    setTimeout(function() {
        $(".btn-batch-update")
            .text('Batch Update')
            .prop("disabled", false);
    }, 15000);
};

window.appendAuthHeader = (opt) => {
    if (typeof indexViewModel.curTreeNodeInfo.data.auth != "undefined") {
        if (indexViewModel.curTreeNodeInfo.data.auth) {
            let mac = indexViewModel.curTreeNodeInfo.data.mac
            let uKey = `cur-username@${mac}`
            let pKey = `cur-password@${mac}`
            var user = storage.getItem(uKey),
                pass = storage.getItem(pKey);

            opt.headers = {
                'Authorization': 'Basic ' + btoa(`${user}:${pass}`)
            };
        }
    } else {
        console.log("No auth info");
    }
};

window.postDeviceApi = (uri, postData) => {
    var opt = {
        method: 'POST',
        data: postData,
        url: "http://" + indexViewModel.curTreeNodeInfo.ip + uri
    };
    appendAuthHeader(opt);
    return $.ajax(opt);
};

window.getDeviceApi = (uri, dataType) => {
    var opt = {
        "dataType": dataType,
        url: "http://" + indexViewModel.curTreeNodeInfo.ip + uri
    };
    appendAuthHeader(opt);
    return $.ajax(opt);
};

window.showLogin = function() {
    let node = indexViewModel.curTreeNodeInfo.data
    let mac = node.mac
    let uKey = `cur-username@${mac}`
    let pKey = `cur-password@${mac}`

    showDialog("Authentication required", {
        html: './html/auth_form.htm',
        cb: function() {
            let u = storage.getItem('auth-username'),
                p = storage.getItem('auth-password')
            let curUser = storage.getItem(uKey),
                curPass = storage.getItem(pKey)

            let ui = $('#cur-username')
            let pi = $('#cur-password')
            if (!$.isEmptyObject(curUser)) {
                ui.val(curUser)
                pi.val(curPass)
            } else {
                ui.val(u)
                pi.val(p)
            }

            $("#f-auth").off('click', 'button.btn-auth')
            $('#f-auth').on('click', 'button.btn-auth', function() {
                storage.setItem(uKey, ui.val())
                storage.setItem(pKey, pi.val())
                closeDialog()
                alert('Authencatation data is ready. Go ahead')
                return false
            })
        }
    })
}

window.checkAuthData = function() {
    if (typeof indexViewModel.curTreeNodeInfo.data.auth == "undefined") 
        return true

    if (indexViewModel.curTreeNodeInfo.data.auth) {
        let node = indexViewModel.curTreeNodeInfo.data
        let mac = node.mac
        let uKey = `cur-username@${mac}`
        let pKey = `cur-password@${mac}`
        let user = storage.getItem(uKey),
            pass = storage.getItem(pKey);

        if ($.isEmptyObject(user) || $.isEmptyObject(pass)) {
            showLogin()
            return false
        }
    }

    return true
}

var dialogAnchor = null;

// Keep the dialog fully inside the window. Centered by default, anchored to the
// given element when set; re-run whenever the dialog or the window is resized.
var positionDialog = () => {
    var dlg = document.getElementById('popupDialog');
    if (!dlg || !dlg.open)
        return;

    var margin = 8;
    var vw = window.innerWidth || document.documentElement.clientWidth;
    var vh = window.innerHeight || document.documentElement.clientHeight;
    var w = dlg.offsetWidth;
    var h = dlg.offsetHeight;
    var left, top;

    if (dialogAnchor && dialogAnchor.length) {
        var rect = dialogAnchor[0].getBoundingClientRect();
        left = rect.left;
        top = rect.top;
    } else {
        left = (vw - w) / 2;
        top = (vh - h) / 2;
    }

    left = Math.max(margin, Math.min(left, vw - w - margin));
    top = Math.max(margin, Math.min(top, vh - h - margin));
    dlg.style.left = Math.round(left) + "px";
    dlg.style.top = Math.round(top) + "px";
};

window.openDialog = function(title, options) {
    var settings = $.extend({
        width: null,
        anchor: null
    }, options);

    var dlg = document.getElementById('popupDialog');
    if (!dlg)
        return;

    $('#popupDialog-title').text(title || '');
    dlg.style.width = settings.width ? settings.width + 'px' : '';
    dialogAnchor = settings.anchor || null;

    if (dlg.open)
        dlg.close();
    dlg.showModal();
    positionDialog();

    var first = dlg.querySelector('#popupMsg input, #popupMsg textarea, #popupMsg select');
    if (first)
        first.focus();
}

window.closeDialog = function() {
    var dlg = document.getElementById('popupDialog');
    if (dlg && dlg.open)
        dlg.close();
}

window.showDialog = function(title, options) {
    let settings = $.extend({
        htmlContent: '',
        html: '',
        cb: null,
    }, options);

    let pop = $("#popupMsg")
    pop.html('')
    if (settings.htmlContent.length) {
        pop.html(settings.htmlContent)
    } else if (settings.html.length) {
        pop.load(settings.html, settings.cb)
    }

    openDialog(title);
}

jQuery(function( $ ) {
    var params={};
    window.location.search.slice(1).split("&").forEach(function(e){
        v_k=e.split("=");
        params[v_k[0]]=v_k[1];
    })
    var lang="en";
    window.config={locale:lang};
    loadGateways();

    $('#btn-logo').click(function() {
        ipcRenderer.send("showAppVersion");
    });

    $('.btn-reload').click(function() {
        $('.btn-reload').text("Loading");
        $(".btn-reload").prop("disabled", true);
        clearDevices();
        loadGateways();
    });

    $('.btn-filter').click(() => {
        $('div.gw-more').hide();
        $('div.gw-filter').toggle(400);
    });

    $('.btn-more').click(() => {
        $('div.gw-filter').hide();
        $('div.gw-more').toggle(400);
    });

    $('#popupDialog .app-dialog-close').click(() => closeDialog());
    $(window).on('resize', positionDialog);
    if (window.ResizeObserver && document.getElementById('popupDialog')) {
        // keep a reference, otherwise the observer may be garbage collected
        window.dialogResizeObserver = new ResizeObserver(positionDialog);
        window.dialogResizeObserver.observe(document.getElementById('popupDialog'));
    }

    $('#gw-mac').on('input', function() {
        var mac = $(this).val();
        if (!mac.length) {
            $('ul.sel-gw li').show();
            return;
        }

        mac = mac.toUpperCase();
        $('ul.sel-gw li').each((i, elt) => {
            if ($(elt).text().includes(mac)) {
                $(elt).show();
            } else {
                $(elt).hide();
            }
        });

    });

    $('.sel-gw').off('click', 'a.gw-item');
    $('.sel-gw').on('click', 'a.gw-item', (e) => {
        $('div.header').hide();
        var host = $(e.target).data('host');
        $('.sel-gw li').removeClass('pure-menu-selected');
        $(e.target).parent().addClass('pure-menu-selected');
        showDialog('Info', {
            htmlContent: "<p>Loading...</p><div id=bar></div>"
        })
        $("#bar").progressbar({
            value: false
        });
        $("#bar").progressbar("option", "value", false);

        var nodeInfo = {
            ip: host
        };
        indexViewModel.curTreeNodeInfo = nodeInfo;
        configApp(nodeInfo);
    });

    $('.btn-batch-update').click(batchUpdate);
    $('.btn-setup-wifi').click(function() {
        $("#main").load("./html/gw_console.htm")
        return false;
    });

    // read config 
    $('#auth-username').val(storage.getItem('auth-username'));
    $('#auth-password').val(storage.getItem('auth-password'));
    $('#auth-username').change(() => storage.setItem('auth-username', $('#auth-username').val())); 
    $('#auth-password').change(() => storage.setItem('auth-password', $('#auth-password').val())); 
});
