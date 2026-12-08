"use strict";
/* ================================================================
   WIRING (eventos)
   ================================================================ */
function wire(){
  if(wire.wired) return; // nunca duplica listeners (ex.: recuperação de erro do boot)
  wire.wired=true;
  wireModalFocus();

  // login
  $("loginBtn").addEventListener("click", login);
  $("loginPass").addEventListener("keydown", e=>{ if(e.key==="Enter") login(); });
  $("loginUser").addEventListener("keydown", e=>{ if(e.key==="Enter") $("loginPass").focus(); });

  // sair
  $("logoutOp").addEventListener("click", logout);
  $("logoutGer").addEventListener("click", logout);

  // gerência ⇄ caixa (o gerente pode operar o caixa sem trocar de sessão)
  $("goCaixaBtn").addEventListener("click", enterCaixaFromManager);
  $("backToGerBtn").addEventListener("click", backToManager);

  // gerência: indicadores (dashboard)
  $("goDashBtn").addEventListener("click", enterDashboard);
  $("dashBackBtn").addEventListener("click", backToManager);
  $("dashFilter").addEventListener("click", e=>{
    const b=e.target.closest("button"); if(!b) return;
    $("dashFilter").querySelectorAll("button").forEach(x=>x.classList.toggle("active", x===b));
    dashDays=parseInt(b.dataset.days,10)||0;
    renderDashboard();
  });

  // mudo
  $("muteBtn").addEventListener("click", ()=>{
    state.muted=!state.muted;
    const button=$("muteBtn");
    const label=state.muted?"Ativar som":"Silenciar som";
    button.setAttribute("aria-pressed", String(state.muted));
    button.setAttribute("aria-label", label);
    button.title=label;
    button.querySelector("use").setAttribute("href", state.muted?"#pdv-icon-volume-off":"#pdv-icon-volume");
  });

  // câmera fallback (só descarta a instância se ela não estiver ligando/ligada)
  $("retryCam").addEventListener("click", ()=>{
    if(!state.scanReady && !state.scanStarting) state.scanner=null;
    startScanner();
  });
  $("manualBtn2").addEventListener("click", openManual);

  // busca de produtos (opção principal de adicionar itens ao carrinho)
  $("prodSearch2").addEventListener("input", e=>{ searchQuery=e.target.value; renderSearch(); });
  $("searchClear").addEventListener("click", ()=>{ searchQuery=""; $("prodSearch2").value=""; renderSearch(); $("prodSearch2").focus(); });
  $("searchResults").addEventListener("click", e=>{
    const b=e.target.closest(".search-item"); if(!b || b.disabled) return;
    addByCode(b.dataset.code);
    renderSearch(); // atualiza o estoque disponível exibido na lista
  });

  // leitor de código de barras (opção secundária, aberto sob demanda)
  $("openScanBtn").addEventListener("click", openScanModal);
  $("scanClose").addEventListener("click", closeScanModal);
  $("scanModal").addEventListener("click", e=>{ if(e.target.id==="scanModal") closeScanModal(); });

  // tocar fora da busca/resultados fecha a busca e volta pra tela normal do caixa
  document.addEventListener("click", e=>{
    if(!searchQuery) return;
    if(!$("operador").classList.contains("is-active")) return;
    if(e.target.closest(".searchbar") || e.target.closest("#searchResults")) return;
    $("prodSearch2").blur();
    resetSearch();
  }, true);

  // carrinho (delegação)
  $("cartList").addEventListener("click", e=>{
    const b=e.target.closest("button"); if(!b) return;
    const code=b.dataset.code, act=b.dataset.act;
    if(act==="plus") changeQty(code,+1);
    else if(act==="minus") changeQty(code,-1);
    else if(act==="del"){
      const it=state.cart.find(i=>i.code===code);
      askConfirm("Remover item","Remover "+(it?it.name:"este item")+" da venda?",()=>removeItem(code),"Remover");
    }
  });

  $("finalizeBtn").addEventListener("click", openPay);
  $("cancelBtn").addEventListener("click", cancelSale);

  // pagamento
  $("payMethods").addEventListener("click", e=>{ const b=e.target.closest("button"); if(b) selectMethod(b.dataset.m); });
  $("payCardType").addEventListener("click", e=>{ const b=e.target.closest("button"); if(b) selectCardType(b.dataset.c); });
  $("payReceived").addEventListener("input", updateChange);
  $("payDiscount").addEventListener("input", updatePayDiscount);
  $("payClose").addEventListener("click", ()=>$("payModal").classList.remove("show"));
  $("payConfirm").addEventListener("click", confirmPay);
  $("payModal").addEventListener("click", e=>{ if(e.target.id==="payModal") $("payModal").classList.remove("show"); });

  // comprovante
  $("receiptClose").addEventListener("click", ()=>$("receiptModal").classList.remove("show"));
  $("receiptPrint").addEventListener("click", printReceipt);
  $("receiptShare").addEventListener("click", shareReceipt);
  $("receiptModal").addEventListener("click", e=>{ if(e.target.id==="receiptModal") $("receiptModal").classList.remove("show"); });

  // pix (config na gerência + copiar no pagamento)
  $("pixSaveBtn").addEventListener("click", savePixConfig);
  $("pixCopyBtn").addEventListener("click", copyPixCode);

  // caixa (operador)
  $("cashBtn").addEventListener("click", openCashModal);
  $("cashDismiss1").addEventListener("click", closeCashModal);
  $("cashDismiss2").addEventListener("click", closeCashModal);
  $("cashOpenBtn").addEventListener("click", openCash);
  $("cashSangria").addEventListener("click", ()=>cashMovement("sangria"));
  $("cashReforco").addEventListener("click", ()=>cashMovement("reforco"));
  $("cashStartClose").addEventListener("click", startCloseCash);
  $("cashBackBtn").addEventListener("click", renderCashModal);
  $("cashConfirmClose").addEventListener("click", confirmCloseCash);
  $("cashModal").addEventListener("click", e=>{ if(e.target.id==="cashModal") closeCashModal(); });

  // backup (gerência)
  $("backupExport").addEventListener("click", exportBackup);
  $("backupImportBtn").addEventListener("click", ()=>$("backupFile").click());
  $("backupFile").addEventListener("change", e=>{
    importBackup(e.target.files && e.target.files[0]);
    e.target.value=""; // permite importar o mesmo arquivo de novo
  });

  // leitor físico de código de barras (USB/Bluetooth): digita os dígitos e envia Enter.
  // Só age na tela do caixa e quando nenhum campo de texto está focado.
  let wedgeBuf="", wedgeT=0;
  document.addEventListener("keydown", e=>{
    if(!state.user) return;
    if(!$("operador").classList.contains("is-active")) return;
    const tag=(document.activeElement&&document.activeElement.tagName)||"";
    if(tag==="INPUT"||tag==="TEXTAREA"||tag==="SELECT") return;
    const now=Date.now();
    if(now-wedgeT>250) wedgeBuf="";   // leitores digitam rápido; pausa longa = começo de outra leitura
    wedgeT=now;
    if(/^\d$/.test(e.key)){ wedgeBuf=(wedgeBuf+e.key).slice(-20); }
    else if(e.key==="Enter"){
      if(wedgeBuf.length>=6){ addByCode(wedgeBuf); e.preventDefault(); }
      wedgeBuf="";
    }else if(e.key!=="Shift"){ wedgeBuf=""; }
  });

  // gerência: tabs
  $("tabEstoque").addEventListener("click", ()=>switchTab("estoque"));
  $("tabVendas").addEventListener("click", ()=>switchTab("vendas"));
  $("tabUsuarios").addEventListener("click", ()=>switchTab("usuarios"));

  // gerência: cadastro de usuários e permissões
  $("addUserBtn").addEventListener("click", addUser);
  $("nu_role").addEventListener("change", syncRolePerm);
  $("nu_pass").addEventListener("keydown", e=>{ if(e.key==="Enter") addUser(); });
  $("userList").addEventListener("change", e=>{
    const cb=e.target.closest("[data-act='togglestock']"); if(!cb) return;
    const row=cb.closest(".urow"); toggleUserStock(row.dataset.username, cb.checked);
  });
  $("userList").addEventListener("click", e=>{
    const b=e.target.closest("[data-act='deluser']"); if(!b) return;
    const row=b.closest(".urow"); deleteUser(row.dataset.username);
  });

  // caixa: adicionar ao estoque (operador autorizado)
  $("restockBtn").addEventListener("click", openRestock);
  $("rs_code").addEventListener("input", updateRestockFound);
  $("rs_results").addEventListener("click", e=>{
    const b=e.target.closest(".search-item"); if(!b) return;
    pickRestockProduct(b.dataset.code);
  });
  $("rsClose").addEventListener("click", closeRestock);
  $("rsConfirm").addEventListener("click", confirmRestock);
  $("restockModal").addEventListener("click", e=>{ if(e.target.id==="restockModal") closeRestock(); });

  // gerência: lista densa só de leitura — o toque no card abre o modal de edição
  $("prodList").addEventListener("click", e=>{
    const row=e.target.closest(".prow[data-code]"); if(!row) return;
    openProdModal(row.dataset.code);
  });
  $("prodList").addEventListener("keydown", e=>{
    if(e.key!=="Enter" && e.key!==" ") return;
    const row=e.target.closest(".prow[data-code]"); if(!row) return;
    e.preventDefault(); openProdModal(row.dataset.code);
  });

  // gerência: modal de produto (criar/editar/excluir)
  $("newProdBtn").addEventListener("click", ()=>openProdModal(null));
  $("addProdBtn").addEventListener("click", saveProdModal);
  $("prodDeleteBtn").addEventListener("click", deleteProdFromModal);
  $("prodModalClose").addEventListener("click", closeProdModal);
  $("prodModal").addEventListener("click", e=>{ if(e.target.id==="prodModal") closeProdModal(); });

  // gerência: preferências (alertas de estoque baixo e validade)
  $("prefsBtn").addEventListener("click", ()=>$("prefsModal").classList.add("show"));
  $("prefsClose").addEventListener("click", ()=>$("prefsModal").classList.remove("show"));
  $("prefsModal").addEventListener("click", e=>{ if(e.target.id==="prefsModal") $("prefsModal").classList.remove("show"); });

  // gerência: busca de produtos
  $("prodSearch").addEventListener("input", e=>{ prodQuery=e.target.value; renderStock(); });

  // gerência: ordenação e filtro de produtos no estoque
  $("prodSort").addEventListener("change", e=>{ prodSort=e.target.value; renderStock(); });
  $("stockFilter").addEventListener("click", e=>{
    const b=e.target.closest("button"); if(!b) return;
    $("stockFilter").querySelectorAll("button").forEach(x=>x.classList.toggle("active", x===b));
    prodFilter=b.dataset.filter;
    renderStock();
  });

  // gerência: limite de estoque baixo configurável
  $("lowThreshold").addEventListener("change", e=>{
    const v=parseInt(e.target.value,10);
    settings.lowStock=(isNaN(v)||v<0)?0:v;
    e.target.value=settings.lowStock;
    sset("pdv:settings", settings);
    renderStock();
  });

  // gerência: dias de antecedência para avisar validade
  $("expThreshold").addEventListener("change", e=>{
    const v=parseInt(e.target.value,10);
    settings.expWarnDays=(isNaN(v)||v<0)?0:v;
    e.target.value=settings.expWarnDays;
    sset("pdv:settings", settings);
    renderStock();
  });

  // gerência: filtro de vendas por data + export CSV
  $("salesDate").addEventListener("change", e=>{ salesFilter=e.target.value?isoToKey(e.target.value):null; renderSales(); });
  $("salesAll").addEventListener("click", ()=>{ salesFilter=null; $("salesDate").value=""; renderSales(); });
  $("exportCsv").addEventListener("click", exportCsv);

  // sincronização entre abas (cards/estoque ao vivo)
  window.addEventListener("storage", e=>{ if(e.key && e.key.indexOf("pdv:")===0) reloadFromStorage(); });

  // vendas: expandir / excluir
  $("salesList").addEventListener("click", e=>{
    const head=e.target.closest("[data-toggle]");
    if(head){
      head.closest(".sale").classList.toggle("open");
      return;
    }
    const btn = e.target.closest("[data-act='deletesale']");
    if(btn){
      const id = btn.dataset.id;
      if(state.user && state.user.role === "gerente"){
        askConfirm(
          "Excluir venda",
          "Tem certeza que deseja excluir esta venda? O estoque dos itens vendidos será devolvido.",
          () => deleteSale(id),
          "Excluir"
        );
      } else {
        toast("Apenas gerentes podem excluir vendas", "bad");
      }
    }
  });

  // Módulo Fiado / Crediário
  if($("tabFiado")) $("tabFiado").addEventListener("click", ()=>switchTab("fiado"));

  if($("fiadoSearch")){
    $("fiadoSearch").addEventListener("input", e=>{
      const q = e.target.value;
      const resEl = $("fiadoResults");
      if(!resEl) return;
      if(!q.trim()){ resEl.style.display="none"; return; }
      const matches = searchCreditoCliente(q);
      if(!matches.length){
        resEl.innerHTML = '<div style="padding:6px;font-size:12px;color:var(--muted)">Nenhum cliente encontrado.</div>';
      }else{
        resEl.innerHTML = matches.map(c => `
          <div class="search-item" data-id="${c.id}" style="padding:6px;border-bottom:1px solid var(--line);cursor:pointer">
            <b>${escapeHtml(c.nome)}</b> <small style="color:var(--muted)">${c.cpf ? "CPF: "+escapeHtml(c.cpf) : ""}</small>
            <div style="font-size:11px">Limite: ${money(c.limite_total)} · Devedor: ${money(c.saldo_devedor_atual)}</div>
          </div>
        `).join("");
      }
      resEl.style.display = "block";
    });

    $("fiadoResults").addEventListener("click", e=>{
      const item = e.target.closest(".search-item");
      if(!item) return;
      const id = item.dataset.id;
      const c = DB.creditoClientes.find(x => x.id === id);
      if(!c) return;
      selectedFiadoClienteId = c.id;
      $("fiadoSearch").value = c.nome;
      $("fiadoResults").style.display = "none";
      $("fiadoClienteInfo").innerHTML = `
        <div style="padding:8px;background:var(--card-bg, #f5f5f5);border-radius:8px;font-size:12.5px">
          <div><b>Cliente:</b> ${escapeHtml(c.nome)} (${c.status})</div>
          <div><b>Limite Total:</b> ${money(c.limite_total)}</div>
          <div><b>Saldo Devedor Atual:</b> ${money(c.saldo_devedor_atual)}</div>
          <div><b>Disponível:</b> <b style="color:var(--ok)">${money(Math.max(0, c.limite_total - c.saldo_devedor_atual))}</b></div>
        </div>
      `;
    });
  }

  if($("fc_btn_save")) $("fc_btn_save").addEventListener("click", saveClienteCreditoForm);
  if($("fc_btn_cancel")) $("fc_btn_cancel").addEventListener("click", resetClienteForm);
  if($("fiadoClienteList")){
    $("fiadoClienteList").addEventListener("click", e=>{
      const b=e.target.closest("[data-act='editcliente']");
      if(b) editClienteCredito(b.dataset.id);
    });
  }

  if($("fiadoFilter")){
    $("fiadoFilter").addEventListener("click", e=>{
      const b=e.target.closest("button"); if(!b) return;
      $("fiadoFilter").querySelectorAll("button").forEach(x=>x.classList.toggle("active", x===b));
      fiadoContaFilter = b.dataset.f || "todos";
      renderFiadoContas();
    });
  }

  if($("fiadoContaList")){
    $("fiadoContaList").addEventListener("click", e=>{
      const bBaixa = e.target.closest("[data-act='baixa']");
      const bAdiar = e.target.closest("[data-act='adiar']");
      if(bBaixa) openBaixaModal(bBaixa.dataset.id);
      if(bAdiar) openAdiarModal(bAdiar.dataset.id);
    });
  }

  if($("baixaClose")) $("baixaClose").addEventListener("click", ()=>$("baixaModal").classList.remove("show"));
  if($("baixaConfirm")) $("baixaConfirm").addEventListener("click", confirmarBaixa);
  if($("baixaMetodo")){
    $("baixaMetodo").addEventListener("click", e=>{
      const b=e.target.closest("button");
      if(b) selectBaixaMetodo(b.dataset.m);
    });
  }
  if($("baixaModal")) $("baixaModal").addEventListener("click", e=>{ if(e.target.id==="baixaModal") $("baixaModal").classList.remove("show"); });

  if($("adiarClose")) $("adiarClose").addEventListener("click", ()=>$("adiarModal").classList.remove("show"));
  if($("adiarConfirm")) $("adiarConfirm").addEventListener("click", confirmarAdiar);
  if($("adiarModal")) $("adiarModal").addEventListener("click", e=>{ if(e.target.id==="adiarModal") $("adiarModal").classList.remove("show"); });

  // teclado manual
  $("keypad").addEventListener("click", e=>{
    const b=e.target.closest("button"); if(!b) return;
    const k=b.dataset.k;
    if(k==="back") manualBuf=manualBuf.slice(0,-1);
    else if(k==="clear") manualBuf="";
    else if(manualBuf.length<14) manualBuf+=k;
    updateManual();
  });
  $("manualClose").addEventListener("click", closeManual);
  $("manualSearch").addEventListener("click", ()=>{
    if(!manualBuf){ return; }
    addByCode(manualBuf);
    closeManual();
    closeScanModal();
  });
  $("manualModal").addEventListener("click", e=>{ if(e.target.id==="manualModal") closeManual(); });

  // confirmação (sheet reutilizável)
  $("confirmYes").addEventListener("click", ()=>{ const cb=confirmCb; closeConfirm(); if(cb) cb(); });
  $("confirmNo").addEventListener("click", closeConfirm);
  $("confirmModal").addEventListener("click", e=>{ if(e.target.id==="confirmModal") closeConfirm(); });

  // Esc fecha qualquer modal aberto (acessibilidade)
  document.addEventListener("keydown", e=>{
    if(e.key!=="Escape") return;
    if($("confirmModal").classList.contains("show")){ closeConfirm(); return; }
    if($("manualModal").classList.contains("show")){ closeManual(); return; }
    if($("scanModal").classList.contains("show")){ closeScanModal(); return; }
    ["payModal","receiptModal","restockModal","cashModal","prodModal","prefsModal","baixaModal","adiarModal"].forEach(id=>{ const m=$(id); if(m && m.classList.contains("show")) m.classList.remove("show"); });
  });

}

function switchTab(which){
  $("tabEstoque").classList.toggle("active",which==="estoque");
  $("tabVendas").classList.toggle("active",which==="vendas");
  $("tabUsuarios").classList.toggle("active",which==="usuarios");
  if($("tabFiado")) $("tabFiado").classList.toggle("active",which==="fiado");
  $("panelEstoque").classList.toggle("is-active",which==="estoque");
  $("panelVendas").classList.toggle("is-active",which==="vendas");
  $("panelUsuarios").classList.toggle("is-active",which==="usuarios");
  if($("panelFiado")) $("panelFiado").classList.toggle("is-active",which==="fiado");
  if(which==="estoque") renderStock();
  else if(which==="vendas"){ renderSales(); renderCashHist(); }
  else if(which==="fiado"){ if(typeof renderFiado==="function") renderFiado(); }
  else renderUsers();
}

/* ---------- service worker (PWA: instalável e offline) ---------- */
if("serviceWorker" in navigator && location.protocol.indexOf("http")===0){
  window.addEventListener("load", ()=>{
    navigator.serviceWorker.register("./sw.js").then(reg=>{
      // procura atualização ao abrir e sempre que o app volta ao primeiro plano
      const check = ()=>{ reg.update().catch(()=>{}); };
      check();
      document.addEventListener("visibilitychange", ()=>{ if(!document.hidden) check(); });
    }).catch(()=>{});
  });
  // quando um SW novo assume o controle, recarrega uma vez para a versão
  // nova valer imediatamente (sem reload na primeira instalação e nunca
  // com venda em andamento — nesse caso ela vale na próxima abertura)
  let hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener("controllerchange", ()=>{
    if(!hadController){ hadController = true; return; }
    if(!state.cart.length) location.reload();
  });
}

/* ---------- start ---------- */
boot().catch(()=>{
  // mesmo com falha inesperada na carga, a interface precisa responder
  try{ wire(); }catch(e){}
  markStorageFailure();
});
