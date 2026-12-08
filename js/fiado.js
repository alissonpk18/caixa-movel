"use strict";
/* ================================================================
   MÓDULO FIADO / CREDIÁRIO PRÓPRIO
   ================================================================ */

let selectedFiadoClienteId = null;
let fiadoContaFilter = "todos"; // todos | atrasado | hoje | pendente
let baixandoContaId = null;
let adiarContaId = null;
let baixaMetodoSelecionado = "DINHEIRO";

/* ---------- Sincronização Local de Status e Inadimplência ---------- */
function syncFiadoStatusLocal(){
  if(!Array.isArray(DB.creditoContas) || !Array.isArray(DB.creditoClientes)) return;
  const hoje = new Date().toISOString().split("T")[0];
  let mudouContas = false;
  let mudouClientes = false;

  DB.creditoContas.forEach(c => {
    if(c.valor_pendente > 0 && c.data_vencimento < hoje && c.status !== 'ATRASADO'){
      c.status = 'ATRASADO';
      mudouContas = true;
    }
  });

  const atrasadosClienteIds = new Set(
    DB.creditoContas.filter(c => c.status === 'ATRASADO' && c.valor_pendente > 0).map(c => c.cliente_id)
  );

  DB.creditoClientes.forEach(cl => {
    if(atrasadosClienteIds.has(cl.id) && cl.status === 'ATIVO'){
      cl.status = 'BLOQUEADO';
      mudouClientes = true;
    }
  });

  if(mudouContas) saveCreditoContas();
  if(mudouClientes) saveCreditoClientes();
}

/* ---------- Busca de Cliente ---------- */
function searchCreditoCliente(query){
  const q = String(query || "").trim().toLowerCase();
  if(!q) return DB.creditoClientes.slice();
  return DB.creditoClientes.filter(c => {
    const nome = String(c.nome || "").toLowerCase();
    const cpf = String(c.cpf || "").replace(/\D/g, "");
    const tel = String(c.telefone || "").replace(/\D/g, "");
    const qClean = q.replace(/\D/g, "");
    return nome.includes(q) || (qClean && (cpf.includes(qClean) || tel.includes(qClean)));
  });
}

/* ---------- Validação no PDV ---------- */
function validateFiado(clienteId, valorCompra){
  const cliente = DB.creditoClientes.find(c => c.id === clienteId);
  if(!cliente){
    return { ok: false, reason: "cliente_nao_encontrado", msg: "Cliente não encontrado na base de crédito." };
  }
  if(!cliente.permite_fiado || cliente.status !== 'ATIVO'){
    return { ok: false, reason: "inativo_ou_bloqueado", msg: `Cliente bloqueado ou sem permissão para compras fiado (Status: ${cliente.status}).`, canOverride: true };
  }

  // Verifica faturas em atraso
  const temAtraso = DB.creditoContas.some(c => c.cliente_id === clienteId && c.status === 'ATRASADO' && c.valor_pendente > 0);
  if(temAtraso){
    return { ok: false, reason: "inadimplente", msg: "Cliente possui faturas em atraso. Bloqueado por inadimplência.", canOverride: true };
  }

  // Verifica limite de crédito
  const novoSaldo = round2((cliente.saldo_devedor_atual || 0) + valorCompra);
  if(novoSaldo > cliente.limite_total){
    const excesso = round2(novoSaldo - cliente.limite_total);
    return { ok: false, reason: "limite_excedido", msg: `Limite excedido em ${money(excesso)}. Limite: ${money(cliente.limite_total)}, Devedor atual: ${money(cliente.saldo_devedor_atual)}.`, canOverride: true };
  }

  return { ok: true, cliente };
}

/* ---------- Override de Gerente no PDV ---------- */
async function verifyManagerPass(plainPassword){
  if(!plainPassword) return false;
  if(typeof hashPassword !== "function") return false;
  const hash = await hashPassword(plainPassword);
  return DB.users.some(u => u.role === "gerente" && (u.passHash === hash || u.password === plainPassword));
}

/* ---------- Finalização de Venda Fiado no PDV ---------- */
function processFiadoSale(clienteId, dataVencimento, overrideGerente, discount=0){
  const total = round2(cartTotal()-discount);
  const cliente = DB.creditoClientes.find(c => c.id === clienteId);
  if(!cliente) return null;

  const valid = validateFiado(clienteId, total);
  if(!valid.ok && !overrideGerente){
    toast(valid.msg, "bad");
    return null;
  }

  // Finaliza a venda principal com método "fiado"
  const payment = {
    method: "fiado",
    clienteId: cliente.id,
    clienteNome: cliente.nome,
    clienteCpf: cliente.cpf,
    dataVencimento: dataVencimento,
    overrideGerente: !!overrideGerente,
    received: total,
    change: 0
  };

  const sale = finalizeSale(payment, discount);
  if(!sale) return null;

  // Cria o registro em contas_receber (creditoContas)
  const conta = {
    id: uid(),
    venda_id: sale.id,
    cliente_id: cliente.id,
    valor_original: total,
    valor_pendente: total,
    data_compra: sale.ts,
    data_vencimento: dataVencimento,
    status: "PENDENTE",
    observacoes: overrideGerente ? "Liberação com override de gerente" : ""
  };

  DB.creditoContas.unshift(conta);
  cliente.saldo_devedor_atual = round2((cliente.saldo_devedor_atual || 0) + total);

  saveCreditoContas();
  saveCreditoClientes();

  if(typeof cloudEnqueueFiadoVenda === "function"){
    cloudEnqueueFiadoVenda(conta);
  }

  return { sale, cliente, conta };
}

/* ---------- Impressão de Comprovante de Promissória ---------- */
function printFiadoPromissoria(sale, cliente, conta){
  const t = new Date(sale.ts).toLocaleString("pt-BR", { day:"2-digit", month:"2-digit", year:"numeric", hour:"2-digit", minute:"2-digit" });
  const venc = isoToBr(conta.data_vencimento);
  const itemsHtml = sale.items.map(i => `<div class="r-it"><span>${escapeHtml(i.name)} ×${i.qty}</span><span>${money(i.price*i.qty)}</span></div>`).join("");

  const contentHtml = `
    <div class="r-head">
      <div class="r-title">${escapeHtml(settings.storeName || "PDV · Caixa Rápido")}</div>
      <div class="r-sub">CONTRATO DE CONFISSÃO DE DÍVIDA</div>
      <div class="r-sub">${t} · Venda: #${sale.id.slice(0,8)}</div>
    </div>
    <div class="r-items" style="border-top:1px dashed #000;border-bottom:1px dashed #000;padding:6px 0;margin:6px 0;">
      <div style="font-weight:bold;margin-bottom:4px">DADOS DO DEVEDOR:</div>
      <div><b>Nome:</b> ${escapeHtml(cliente.nome)}</div>
      <div><b>CPF:</b> ${escapeHtml(cliente.cpf || "Não informado")}</div>
      <div><b>Telefone:</b> ${escapeHtml(cliente.telefone || "Não informado")}</div>
    </div>
    <div class="r-items">${itemsHtml}</div>
    <div class="r-total"><span>VALOR DA COMPRA</span><span>${money(sale.total)}</span></div>
    <div style="font-size:12px;margin:6px 0">
      <div><b>Data de Vencimento:</b> ${venc}</div>
      <div><b>Saldo Devedor Acumulado:</b> ${money(cliente.saldo_devedor_atual)}</div>
    </div>
    <div style="font-size:10px;text-align:justify;margin:12px 0;line-height:1.3">
      Reconheço(emos) a exatidão desta CONTA PROMISSÓRIA no valor acima indicado, a qual me comprometo a pagar na data de vencimento estipulada neste documento.
    </div>
    <div style="margin-top:28px;text-align:center">
      ____________________________________________<br/>
      <b>${escapeHtml(cliente.nome)}</b><br/>
      <span style="font-size:10px">Assinatura do Cliente</span>
    </div>
  `;

  const w = window.open("", "_blank", "width=380,height=680");
  if(!w){ toast("Permita pop-ups para imprimir a promissória", "bad"); return; }
  w.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Termo de Confissão de Dívida</title><style>
    body{font-family:ui-monospace,Menlo,Consolas,monospace;padding:16px;color:#000;font-size:12px}
    .r-head{text-align:center;margin-bottom:10px}.r-title{font-weight:800;font-size:15px;font-family:sans-serif}
    .r-sub{font-size:11px;color:#444}
    .r-it{display:flex;justify-content:space-between;padding:2px 0;gap:8px}
    .r-total{display:flex;justify-content:space-between;font-weight:800;font-size:15px;border-top:1px dashed #000;border-bottom:1px dashed #000;padding:6px 0;margin:6px 0}
  </style></head><body>${contentHtml}<script>window.onload=function(){window.print();}<\/script></body></html>`);
  w.document.close();
}

/* ================================================================
   INTERFACE NA GERÊNCIA (BACKOFFICE)
   ================================================================ */

function renderFiado(){
  syncFiadoStatusLocal();
  renderFiadoClientes();
  renderFiadoContas();
}

/* ---------- Gestão de Clientes ---------- */
function renderFiadoClientes(){
  const el = $("fiadoClienteList");
  if(!el) return;
  if(!DB.creditoClientes.length){
    el.innerHTML = '<div class="empty-list">Nenhum cliente cadastrado no fiado.</div>';
    return;
  }

  el.innerHTML = DB.creditoClientes.map(c => {
    const isBloq = c.status === 'BLOQUEADO';
    const isNoFiado = !c.permite_fiado;
    const badgeCls = isBloq ? "bad" : (isNoFiado ? "warn" : "ok");
    const badgeTxt = isBloq ? "BLOQUEADO" : (isNoFiado ? "SEM PERMISSÃO" : "ATIVO");

    return `
      <div class="urow" style="flex-direction:column;align-items:stretch;gap:6px">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <div>
            <b>${escapeHtml(c.nome)}</b>
            <span class="urole ${badgeCls}" style="margin-left:6px">${badgeTxt}</span>
          </div>
          <button class="btn btn-ghost btn-inline" data-act="editcliente" data-id="${c.id}" style="padding:4px 8px;font-size:12px">Editar</button>
        </div>
        <div style="font-size:12px;color:var(--muted)">
          ${c.cpf ? "CPF: " + escapeHtml(c.cpf) + " · " : ""}${c.telefone ? "Tel: " + escapeHtml(c.telefone) : ""}
        </div>
        <div style="display:flex;justify-content:space-between;font-size:12.5px;border-top:1px dashed var(--line);padding-top:4px;margin-top:2px">
          <span>Limite: <b>${money(c.limite_total)}</b></span>
          <span>Devedor: <b style="color:${c.saldo_devedor_atual > 0 ? "var(--bad)" : "inherit"}">${money(c.saldo_devedor_atual)}</b></span>
        </div>
      </div>
    `;
  }).join("");
}

function saveClienteCreditoForm(){
  const err = $("fc_err");
  const id = $("fc_id").value;
  const nome = $("fc_nome").value.trim();
  const cpf = $("fc_cpf").value.trim();
  const telefone = $("fc_telefone").value.trim();
  const limite = parseMoney($("fc_limite").value);
  const permite = $("fc_permite").checked;
  const status = $("fc_status").value;

  if(!nome){ err.textContent = "Informe o nome do cliente."; return; }
  if(isNaN(limite) || limite < 0){ err.textContent = "Limite de crédito inválido."; return; }

  if(id){
    const c = DB.creditoClientes.find(x => x.id === id);
    if(c){
      c.nome = nome;
      c.cpf = cpf;
      c.telefone = telefone;
      c.limite_total = round2(limite);
      c.permite_fiado = permite;
      c.status = status;
      toast("✓ Cliente atualizado", "ok");
    }
  }else{
    if(cpf && DB.creditoClientes.some(x => x.cpf && x.cpf === cpf)){
      err.textContent = "Já existe um cliente com este CPF."; return;
    }
    const novo = {
      id: uid(),
      nome, cpf, telefone,
      limite_total: round2(limite),
      saldo_devedor_atual: 0,
      status,
      permite_fiado: permite
    };
    DB.creditoClientes.unshift(novo);
    toast("✓ Cliente cadastrado no fiado", "ok");
  }

  err.textContent = "";
  resetClienteForm();
  saveCreditoClientes();
  renderFiadoClientes();
}

function editClienteCredito(id){
  const c = DB.creditoClientes.find(x => x.id === id);
  if(!c) return;
  $("fc_id").value = c.id;
  $("fc_nome").value = c.nome;
  $("fc_cpf").value = c.cpf || "";
  $("fc_telefone").value = c.telefone || "";
  $("fc_limite").value = c.limite_total.toFixed(2);
  $("fc_permite").checked = c.permite_fiado;
  $("fc_status").value = c.status;
  $("fc_btn_save").textContent = "Salvar cliente";
  $("fc_btn_cancel").style.display = "";
}

function resetClienteForm(){
  $("fc_id").value = "";
  $("fc_nome").value = "";
  $("fc_cpf").value = "";
  $("fc_telefone").value = "";
  $("fc_limite").value = "";
  $("fc_permite").checked = true;
  $("fc_status").value = "ATIVO";
  $("fc_err").textContent = "";
  $("fc_btn_save").textContent = "Cadastrar cliente";
  $("fc_btn_cancel").style.display = "none";
}

/* ---------- Gestão de Contas a Receber ---------- */
function renderFiadoContas(){
  const el = $("fiadoContaList");
  if(!el) return;

  const hoje = new Date().toISOString().split("T")[0];
  let list = DB.creditoContas.filter(c => c.valor_pendente > 0);

  if(fiadoContaFilter === "atrasado"){
    list = list.filter(c => c.status === 'ATRASADO' || c.data_vencimento < hoje);
  }else if(fiadoContaFilter === "hoje"){
    list = list.filter(c => c.data_vencimento === hoje);
  }else if(fiadoContaFilter === "pendente"){
    list = list.filter(c => c.data_vencimento > hoje);
  }

  if(!list.length){
    el.innerHTML = '<div class="empty-list">Nenhuma fatura encontrada neste filtro.</div>';
    return;
  }

  list.sort((a,b) => a.data_vencimento.localeCompare(b.data_vencimento));

  el.innerHTML = list.map(c => {
    const cliente = DB.creditoClientes.find(x => x.id === c.cliente_id) || { nome: "Cliente Removido" };
    const isVencida = c.data_vencimento < hoje;
    const isHoje = c.data_vencimento === hoje;
    const badgeCls = isVencida ? "bad" : (isHoje ? "warn" : "ger");
    const statusTxt = isVencida ? "ATRASADA" : (isHoje ? "VENCE HOJE" : "A VENCER");

    return `
      <div class="sale">
        <div class="head" style="cursor:default">
          <div class="meta">
            <b>${escapeHtml(cliente.nome)}</b> · Vence: <b>${isoToBr(c.data_vencimento)}</b>
            <span class="urole ${badgeCls}" style="margin-left:4px">${statusTxt}</span>
          </div>
          <div class="amt">${money(c.valor_pendente)}</div>
        </div>
        <div style="font-size:12px;color:var(--muted);padding:4px 0">
          Original: ${money(c.valor_original)} · Compra: ${new Date(c.data_compra).toLocaleDateString("pt-BR")}
          ${c.observacoes ? `<br/><i>Obs: ${escapeHtml(c.observacoes)}</i>` : ""}
        </div>
        <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:6px;border-top:1px dashed var(--line);padding-top:8px">
          <button class="btn btn-ghost btn-inline" data-act="adiar" data-id="${c.id}" style="padding:4px 10px;font-size:12px">Adiar Vencimento</button>
          <button class="btn btn-ok btn-inline" data-act="baixa" data-id="${c.id}" style="padding:4px 10px;font-size:12px">Dar Baixa</button>
        </div>
      </div>
    `;
  }).join("");
}

/* ---------- Baixa de Pagamento ---------- */
function openBaixaModal(contaId){
  const c = DB.creditoContas.find(x => x.id === contaId);
  if(!c) return;
  baixandoContaId = c.id;
  const cliente = DB.creditoClientes.find(x => x.id === c.cliente_id) || { nome: "Cliente" };

  $("baixaInfo").innerHTML = `
    <div><b>Cliente:</b> ${escapeHtml(cliente.nome)}</div>
    <div><b>Valor Pendente:</b> ${money(c.valor_pendente)}</div>
    <div><b>Vencimento:</b> ${isoToBr(c.data_vencimento)}</div>
  `;
  $("baixaValor").value = c.valor_pendente.toFixed(2);
  $("baixaErr").textContent = "";
  baixaMetodoSelecionado = "DINHEIRO";
  selectBaixaMetodo("DINHEIRO");

  $("baixaModal").classList.add("show");
  setTimeout(() => { try{ $("baixaValor").focus(); }catch(e){} }, 120);
}

function selectBaixaMetodo(m){
  baixaMetodoSelecionado = m;
  $("baixaMetodo").querySelectorAll("button").forEach(b => b.classList.toggle("active", b.dataset.m === m));
}

function confirmarBaixa(){
  const err = $("baixaErr");
  if(!baixandoContaId) return;
  const c = DB.creditoContas.find(x => x.id === baixandoContaId);
  if(!c){ err.textContent = "Fatura não encontrada."; return; }

  const valor = parseMoney($("baixaValor").value);
  if(isNaN(valor) || valor <= 0){ err.textContent = "Informe um valor válido."; return; }
  if(valor > c.valor_pendente){ err.textContent = "Valor digitado é maior que o saldo pendente da fatura."; return; }

  const cliente = DB.creditoClientes.find(x => x.id === c.cliente_id);

  // Aplicação da baixa local
  c.valor_pendente = round2(c.valor_pendente - valor);
  if(c.valor_pendente <= 0){
    c.status = 'PAGO';
  }else{
    c.status = 'PAGO_PARCIAL';
  }

  if(cliente){
    cliente.saldo_devedor_atual = round2(Math.max(0, cliente.saldo_devedor_atual - valor));
  }

  const pagamento = {
    id: uid(),
    conta_receber_id: c.id,
    valor_pago: valor,
    data_pagamento: new Date().toISOString(),
    metodo_pagamento: baixaMetodoSelecionado,
    operador_id: state.user ? state.user.username : ""
  };

  saveCreditoContas();
  saveCreditoClientes();

  if(typeof cloudEnqueueFiadoPagamento === "function"){
    cloudEnqueueFiadoPagamento(pagamento);
  }

  // Se o cliente zerou atrasos, desbloqueia automaticamente
  if(cliente && cliente.status === 'BLOQUEADO'){
    const aindaTemAtraso = DB.creditoContas.some(x => x.cliente_id === cliente.id && x.status === 'ATRASADO' && x.valor_pendente > 0);
    if(!aindaTemAtraso){
      cliente.status = 'ATIVO';
      saveCreditoClientes();
    }
  }

  $("baixaModal").classList.remove("show");
  toast(`✓ Baixa de ${money(valor)} registrada!`, "ok");
  renderFiado();
}

/* ---------- Adiar Vencimento ---------- */
function openAdiarModal(contaId){
  const c = DB.creditoContas.find(x => x.id === contaId);
  if(!c) return;
  adiarContaId = c.id;
  const cliente = DB.creditoClientes.find(x => x.id === c.cliente_id) || { nome: "Cliente" };

  $("adiarInfo").innerHTML = `
    <div><b>Cliente:</b> ${escapeHtml(cliente.nome)}</div>
    <div><b>Vencimento Atual:</b> ${isoToBr(c.data_vencimento)}</div>
  `;
  $("adiarData").value = c.data_vencimento;
  $("adiarMotivo").value = "";
  $("adiarErr").textContent = "";

  $("adiarModal").classList.add("show");
}

function confirmarAdiar(){
  const err = $("adiarErr");
  if(!adiarContaId) return;
  const c = DB.creditoContas.find(x => x.id === adiarContaId);
  if(!c){ err.textContent = "Fatura não encontrada."; return; }

  const novaData = $("adiarData").value;
  const motivo = $("adiarMotivo").value.trim();

  if(!novaData){ err.textContent = "Selecione a nova data de vencimento."; return; }
  if(!motivo){ err.textContent = "Informe o motivo do adiamento (auditoria)."; return; }

  const dataAntiga = c.data_vencimento;
  c.data_vencimento = novaData;
  c.status = 'RENEGOCIADO';
  const logAudit = `[${new Date().toLocaleDateString("pt-BR")}] Adiado de ${isoToBr(dataAntiga)} para ${isoToBr(novaData)} por ${state.user ? state.user.username : "gerente"}. Motivo: ${motivo}`;
  c.observacoes = c.observacoes ? c.observacoes + " | " + logAudit : logAudit;

  saveCreditoContas();
  syncFiadoStatusLocal();

  $("adiarModal").classList.remove("show");
  toast("✓ Vencimento atualizado", "ok");
  renderFiado();
}
