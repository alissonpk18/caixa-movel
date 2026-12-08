"use strict";
/* ================================================================
   NUVEM (modo SaaS) — sincronização opcional via Supabase.

   Sem js/config.js preenchido o app roda 100% local; nada aqui executa.

   Modelo: a plataforma (você) cria a empresa e cadastra gerente/caixa
   pelo admin.html. O aparelho do lojista NÃO tem nenhuma tela extra de
   "conectar à nuvem" — é só o login de sempre (usuário/senha). Se o
   usuário digitado não existe neste aparelho, a nuvem é consultada
   (RPC login_operator, que roda no banco e confere a senha com o mesmo
   hash SHA-256 já usado localmente); se bater, o aparelho se vincula
   automaticamente àquela empresa e baixa os dados dela. Da próxima vez
   o login já resolve local, sem round-trip.

   O vínculo aparelho↔empresa usa uma sessão anônima do Supabase Auth
   (grátis, sem e-mail) só para o RLS saber "este aparelho pertence à
   empresa X" — habilite Authentication → Anonymous Sign-Ins no projeto.

   Estratégia: offline-first. O app opera sempre sobre o storage local;
   esta camada empurra mudanças (push, com debounce) e puxa o estado da
   nuvem (pull) ao abrir, ao voltar ao primeiro plano e a cada minuto.

   Conflitos — kv de configuração e metadados de produto (nome/preço/
   custo/validade) seguem "última escrita vence": simples, e uma segunda
   gerência mexendo ao mesmo tempo é raro. Três coisas NÃO podem ser
   assim, porque dois aparelhos mexendo nelas ao mesmo tempo é comum e
   uma "vencer" apaga silenciosamente o que o outro fez:
   - QUANTIDADE em estoque: nunca sincronizada por valor absoluto — toda
     mudança vira uma fila de operações (venda, ajuste relativo,
     correção absoluta) aplicada por RPCs atômicas no banco.
   - VENDAS: sempre foram append-only (upsert idempotente por id).
   - CAIXA (abertura/sangria/reforço/fechamento): também append-only —
     cada ação é um evento próprio, e o estado é reconstruído
     reproduzindo os eventos em ordem (nunca mais um documento único). */
/* versão pinada (não "@2" flutuante) + verificação de integridade (SRI):
   um CDN comprometido não pode trocar silenciosamente o código que fala
   com a nuvem de todas as empresas. Ao atualizar a versão, recalcule o
   hash: curl -sL <url> | openssl dgst -sha384 -binary | openssl base64 -A */
const CLOUD_LIB_URL = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.min.js";
const CLOUD_LIB_SRI = "sha384-GFr3yTh5lJznCbZfpTtXnwboFsxqtTQoeTZCRHhE0579KrRmlCzen5AA8ohaB5ug";
const CLOUD_PULL_MS = 60000;

let sbClient = null;        // cliente Supabase (null = lib não carregada/sem config)
let cloudStoreId = null;    // id da empresa vinculada a este aparelho (null = ainda não vinculado)
let cloudApplying = false;  // aplicando um pull: não re-marcar como sujo
/* "users" não existe mais aqui — operadores vivem na tabela `operators`
   (achado A-03), geridos pelo console admin ou (só para novos caixas)
   pela gerência via RPC create_operator; nunca por upsert direto do
   aparelho, que o RLS bloqueia. */
const cloudDirty = { products:false, sales:false, stock:false, cashEvents:false, settings:false, fiadoClientes:false, fiadoContas:false, fiadoPagamentos:false };
let cloudPushT = null;

function cloudEnabled(){
  return typeof CLOUD_CONFIG !== "undefined" && !!(CLOUD_CONFIG && CLOUD_CONFIG.url && CLOUD_CONFIG.anonKey);
}
function cloudOn(){ return !!(sbClient && cloudStoreId); }

/* Indicador LED visual da conexão de nuvem */
function updateCloudLed(status){
  const led = document.getElementById("cloudStatusLed");
  if(!led) return;
  led.classList.remove("ok", "bad", "off");
  if(!cloudEnabled()){
    led.style.display = "none";
    return;
  }
  led.style.display = "block";
  if(status === "ok"){
    led.classList.add("ok");
    led.title = "Nuvem conectada e sincronizada";
  }else if(status === "bad"){
    led.classList.add("bad");
    led.title = "Sem conexão ou erro com a nuvem";
  }else{
    led.classList.add("off");
    led.title = "Aguardando conexão com a nuvem...";
  }
}

/* carrega a lib só quando a nuvem está configurada (não pesa o modo local) */
function cloudLoadLib(){
  return new Promise((resolve, reject)=>{
    if(window.supabase && window.supabase.createClient) return resolve();
    const s=document.createElement("script");
    s.src=CLOUD_LIB_URL; s.async=true;
    s.integrity=CLOUD_LIB_SRI; s.crossOrigin="anonymous"; s.referrerPolicy="no-referrer";
    s.onload=()=>resolve();
    s.onerror=()=>reject(new Error("biblioteca da nuvem não carregou"));
    document.head.appendChild(s);
  });
}

/* chamado pelo boot(); nunca bloqueia a abertura do app. Garante uma
   sessão anônima (identidade do aparelho perante o RLS) e, se este
   aparelho já estiver vinculado a uma empresa de uma sessão anterior,
   retoma a sincronização sem precisar logar de novo. */
async function cloudInit(){
  if(!cloudEnabled()){
    updateCloudLed("off");
    return;
  }
  updateCloudLed("off");

  // Monitoramento de rede imediato
  window.addEventListener("online", ()=>{
    if(cloudOn()){
      cloudSync().catch(()=>{});
    }else{
      sbClient.from("device_links").select("store_id").limit(1)
        .then(({error})=> updateCloudLed(error ? "bad" : "ok"))
        .catch(()=> updateCloudLed("bad"));
    }
  });
  window.addEventListener("offline", ()=> updateCloudLed("bad"));

  try{
    await cloudLoadLib();
    sbClient = window.supabase.createClient(CLOUD_CONFIG.url, CLOUD_CONFIG.anonKey);
    const { data } = await sbClient.auth.getSession();
    if(!data || !data.session){
      const r = await sbClient.auth.signInAnonymously();
      if(r.error) throw r.error;
    }
    const { data:dl, error } = await sbClient.from("device_links").select("store_id").maybeSingle();
    if(!error && dl && dl.store_id){
      cloudStoreId = dl.store_id;
      await cloudPull();
      cloudStartLoops();
    }
    updateCloudLed("ok");
  }catch(e){
    updateCloudLed("bad");
  }
}

/* chamado pelo login() quando o usuário não existe neste aparelho.
   Pergunta à nuvem "de qual empresa é este usuário?", com a senha
   conferida no banco (mesmo hash SHA-256 do modo local). Se bater,
   vincula o aparelho e baixa os dados da empresa. */
async function cloudRouteLogin(username, plainPassword){
  if(!cloudEnabled() || !sbClient) return false;
  try{
    const hash = await hashPassword(plainPassword);
    if(!hash) return false;
    const { data, error } = await sbClient.rpc("login_operator", { p_username:username, p_hash:hash });
    if(error || !data || !data.length){
      if(error) updateCloudLed("bad");
      return false;
    }
    const newStoreId = data[0].store_id;
    /* aparelho usado antes por OUTRA empresa (raro — reaproveitado,
       revogado e realugado etc.): zera o cache local antes de puxar,
       senão o merge incremental de vendas (cloudPull) misturaria
       vendas de duas empresas diferentes no mesmo aparelho */
    const prevStoreId = await sget("pdv:cloudLastStoreId");
    if(prevStoreId && prevStoreId !== newStoreId){
      DB.products=[]; DB.sales=[]; DB.users=[]; DB.cash={ open:null, history:[] };
      if(typeof settings === "object"){
        settings.lowStock = 5;
        settings.expWarnDays = 30;
        settings.pixKey = "";
        settings.pixName = "";
        settings.pixCity = "";
        settings.storeName = "";
      }
      await sset("pdv:cloudSalesPullMark:"+prevStoreId, null);
    }
    cloudStoreId = newStoreId;
    await sset("pdv:cloudLastStoreId", newStoreId);
    await cloudPull();
    cloudStartLoops();
    updateCloudLed("ok");
    return true;
  }catch(e){
    updateCloudLed("bad");
    return false;
  }
}

/* ---------- push (local → nuvem) ---------- */
/* chamado pelos save* do store.js; agrupa mudanças num único envio */
function cloudMarkDirty(kind){
  if(!cloudEnabled() || cloudApplying) return;
  if(kind in cloudDirty) cloudDirty[kind]=true;
  if(!cloudOn()) return;               // ainda não vinculado: fica pendente
  clearTimeout(cloudPushT);
  cloudPushT=setTimeout(()=>{ cloudPush().catch(()=>{}); }, 1500);
}

async function cloudPush(){
  if(!cloudOn() || !navigator.onLine) return;
  if(cloudDirty.products){        await cloudPushProducts();        cloudDirty.products=false; }
  if(cloudDirty.sales){           await cloudPushSales();           cloudDirty.sales=false; }
  if(cloudDirty.stock){           await cloudPushStock();           cloudDirty.stock=false; }
  if(cloudDirty.cashEvents){      await cloudPushCashEvents();      cloudDirty.cashEvents=false; }
  if(cloudDirty.settings){        await cloudPushKV("settings");     cloudDirty.settings=false; }
  if(cloudDirty.fiadoClientes){   try{ await cloudPushFiadoClientes();   cloudDirty.fiadoClientes=false; }catch(e){} }
  if(cloudDirty.fiadoContas){     try{ await cloudPushFiadoVendas();     cloudDirty.fiadoContas=false; }catch(e){} }
  if(cloudDirty.fiadoPagamentos){ try{ await cloudPushFiadoPagamentos(); cloudDirty.fiadoPagamentos=false; }catch(e){} }
}

/* metadados (nome/preço/custo/validade) + inserção de produto novo.
   qty vai junto por simplicidade, mas o banco ignora esse campo num
   UPDATE (gatilho products_protect_qty) — só entra de fato num INSERT
   (produto que ainda não existia na nuvem). Mudar a quantidade de um
   produto já existente é sempre via fila (venda/ajuste/correção). */
async function cloudPushProducts(){
  const rows = DB.products.map(p=>({
    store_id:cloudStoreId, code:String(p.code), name:p.name,
    price:p.price, cost:(p.cost==null?null:p.cost), qty:p.qty, exp:p.exp||null
  }));
  if(rows.length){
    const { error } = await sbClient.from("products").upsert(rows);
    if(error) throw error;
  }
  // remove da nuvem o que foi excluído localmente
  let del = sbClient.from("products").delete().eq("store_id", cloudStoreId);
  if(rows.length){
    const codes = rows.map(r=>'"'+r.code.replace(/["\\,()]/g,"")+'"').join(",");
    del = del.not("code","in","("+codes+")");
  }
  const { error } = await del;
  if(error) throw error;
}

/* fila explícita (achado A-07): cada venda finalizada entra numa lista
   persistida e só sai dela quando o servidor confirma a RPC apply_sale
   (idempotente — reenviar não duplica nem debita de novo). Substitui a
   antiga janela "desde a última vez, com 1h de sobreposição", que
   dependia do relógio do aparelho e podia deixar vendas para trás. */
async function cloudPushSales(){
  // 1. Processar Deleções pendentes primeiro
  const pendingDeletes = (await sget("pdv:cloudPendingSalesDeletions")) || [];
  for(let i = 0; i < pendingDeletes.length; i++){
    const id = pendingDeletes[i];
    const { error } = await sbClient.rpc("cancel_sale", { p_sale_id: id });
    if(error){
      await sset("pdv:cloudPendingSalesDeletions", pendingDeletes.slice(i));
      throw error;
    }
  }
  await sset("pdv:cloudPendingSalesDeletions", []);

  // 2. Processar novas vendas
  const pending = (await sget("pdv:cloudPendingSales")) || [];
  for(let i=0;i<pending.length;i++){
    const sale = DB.sales.find(s=>s.id===pending[i]);
    if(!sale) continue; // nada a enviar (não deveria acontecer)
    const { error } = await sbClient.rpc("apply_sale", { p_sale: sale });
    if(error){ await sset("pdv:cloudPendingSales", pending.slice(i)); throw error; }
  }
  await sset("pdv:cloudPendingSales", []);
}

/* fila de ajustes de estoque (achado A-02): ajustes relativos primeiro
   (reposição — soma), depois correções absolutas (edição manual da
   gerência / restauração de backup — define). Cada RPC é atômica no
   banco; em caso de erro, preserva só o que ainda não foi aplicado. */
async function cloudPushStock(){
  const deltas = (await sget("pdv:cloudPendingStockDeltas")) || [];
  for(let i=0;i<deltas.length;i++){
    const { code, delta } = deltas[i];
    const { error } = await sbClient.rpc("adjust_stock", { p_code:code, p_delta:delta });
    if(error){ await sset("pdv:cloudPendingStockDeltas", deltas.slice(i)); throw error; }
  }
  await sset("pdv:cloudPendingStockDeltas", []);

  const sets = (await sget("pdv:cloudPendingStockSets")) || {};
  for(const code of Object.keys(sets)){
    const { error } = await sbClient.rpc("set_stock", { p_code:code, p_qty:sets[code] });
    if(error){ await sset("pdv:cloudPendingStockSets", sets); throw error; }
    delete sets[code];
  }
  await sset("pdv:cloudPendingStockSets", sets); // {} se tudo foi aplicado
}

/* chamado por js/sale.js ao finalizar uma venda. */
async function cloudEnqueueSale(id){
  if(!cloudEnabled()) return;
  try{
    const list = (await sget("pdv:cloudPendingSales")) || [];
    if(!list.includes(id)){ list.push(id); await sset("pdv:cloudPendingSales", list); }
  }catch(e){}
  cloudMarkDirty("sales");
}
/* chamado por js/sale.js ao excluir uma venda. */
async function cloudEnqueueSaleDeletion(id){
  if(!cloudEnabled()) return;
  try{
    // Se a venda excluída ainda não foi enviada para a nuvem, basta removê-la da fila de novas vendas
    let pendingSales = (await sget("pdv:cloudPendingSales")) || [];
    if(pendingSales.includes(id)){
      pendingSales = pendingSales.filter(x => x !== id);
      await sset("pdv:cloudPendingSales", pendingSales);
      return;
    }
    // Caso contrário, enfileira a deleção
    const list = (await sget("pdv:cloudPendingSalesDeletions")) || [];
    if(!list.includes(id)){
      list.push(id);
      await sset("pdv:cloudPendingSalesDeletions", list);
    }
  }catch(e){}
  cloudMarkDirty("sales");
}
/* chamado por js/cashbox.js ao confirmar uma reposição (+Estoque). */
async function cloudEnqueueStockDelta(code, delta){
  if(!cloudEnabled() || !delta) return;
  try{
    const list = (await sget("pdv:cloudPendingStockDeltas")) || [];
    list.push({ code:String(code), delta });
    await sset("pdv:cloudPendingStockDeltas", list);
  }catch(e){}
  cloudMarkDirty("stock");
}
/* chamado por js/main.js (edição manual da quantidade pela gerência) e
   por js/backup.js (restauração de backup) — "definir", não "somar". */
async function cloudEnqueueStockSet(code, qty){
  if(!cloudEnabled()) return;
  try{
    const map = (await sget("pdv:cloudPendingStockSets")) || {};
    map[String(code)] = qty;
    await sset("pdv:cloudPendingStockSets", map);
  }catch(e){}
  cloudMarkDirty("stock");
}

/* chamado por js/users.js quando a gerência cadastra um caixa com a
   empresa na nuvem: reautentica com usuário+senha do gerente logado
   (RPC create_operator) em vez de confiar no vínculo do aparelho
   (device_links), que não diz qual usuário está logado nele agora —
   só quem sabe a senha de um gerente da loja consegue cadastrar. */
async function cloudCreateOperator(newUser){
  if(!cloudOn()) return { error:"Sem conexão com a nuvem — tente de novo." };
  const mgr = state.user;
  if(!mgr || mgr.role!=="gerente" || !mgr.passHash) return { error:"Sessão inválida." };
  try{
    const hash = await hashPassword(newUser.password);
    if(!hash) return { error:"Não foi possível gerar a senha neste navegador." };
    const { error } = await sbClient.rpc("create_operator", {
      p_mgr_username: mgr.username, p_mgr_hash: mgr.passHash,
      p_new_username: newUser.username, p_new_name: newUser.name,
      p_new_can_add_stock: !!newUser.canAddStock, p_new_hash: hash
    });
    if(error){
      const dup = /duplicate|unique|already exists/i.test(error.message||"");
      return { error: dup ? "Este login já existe (em alguma empresa) — escolha outro." : "Não foi possível cadastrar — tente de novo." };
    }
    await cloudPull();
    return { ok:true };
  }catch(e){ return { error:"Sem conexão com a nuvem — tente de novo." }; }
}

async function cloudPushFiadoClientes(){
  if(!cloudOn()) return;
  const rows = DB.creditoClientes.map(c => ({
    id: c.id,
    store_id: cloudStoreId,
    nome: c.nome,
    cpf: c.cpf || null,
    telefone: c.telefone || null,
    limite_total: c.limite_total,
    saldo_devedor_atual: c.saldo_devedor_atual,
    status: c.status,
    permite_fiado: c.permite_fiado
  }));
  if(rows.length){
    const { error } = await sbClient.from("credito_clientes").upsert(rows);
    if(error) throw error;
  }
}

async function cloudEnqueueFiadoVenda(conta){
  if(!cloudEnabled()) return;
  try{
    const list = (await sget("pdv:cloudPendingFiadoVendas")) || [];
    list.push(conta);
    await sset("pdv:cloudPendingFiadoVendas", list);
  }catch(e){}
  cloudMarkDirty("fiadoContas");
}

async function cloudPushFiadoVendas(){
  if(!cloudOn()) return;
  const pending = (await sget("pdv:cloudPendingFiadoVendas")) || [];
  for(let i=0; i<pending.length; i++){
    const conta = pending[i];
    const { error } = await sbClient.rpc("apply_fiado_venda", { p_venda: conta });
    if(error){ await sset("pdv:cloudPendingFiadoVendas", pending.slice(i)); throw error; }
  }
  await sset("pdv:cloudPendingFiadoVendas", []);
}

async function cloudEnqueueFiadoPagamento(pagamento){
  if(!cloudEnabled()) return;
  try{
    const list = (await sget("pdv:cloudPendingFiadoPagamentos")) || [];
    list.push(pagamento);
    await sset("pdv:cloudPendingFiadoPagamentos", list);
  }catch(e){}
  cloudMarkDirty("fiadoPagamentos");
}

async function cloudPushFiadoPagamentos(){
  if(!cloudOn()) return;
  const pending = (await sget("pdv:cloudPendingFiadoPagamentos")) || [];
  for(let i=0; i<pending.length; i++){
    const pag = pending[i];
    const { error } = await sbClient.rpc("apply_fiado_pagamento", { p_pagamento: pag });
    if(error){ await sset("pdv:cloudPendingFiadoPagamentos", pending.slice(i)); throw error; }
  }
  await sset("pdv:cloudPendingFiadoPagamentos", []);
}

async function cloudPushKV(key){
  const { error } = await sbClient.from("kv").upsert({ store_id:cloudStoreId, key, value:settings });
  if(error) throw error;
}

/* fila de eventos de caixa (achado A-06): abertura, sangria, reforço e
   fechamento entram como eventos independentes — nunca mais um upsert
   do documento inteiro, que apagava o movimento feito por outro
   aparelho enquanto este estava sem sincronizar. */
async function cloudEnqueueCashEvent(type, data){
  if(!cloudEnabled()) return;
  try{
    const list = (await sget("pdv:cloudPendingCashEvents")) || [];
    list.push({ id:uid(), at:new Date().toISOString(), type, data });
    await sset("pdv:cloudPendingCashEvents", list);
  }catch(e){}
  cloudMarkDirty("cashEvents");
}
async function cloudPushCashEvents(){
  const pending = (await sget("pdv:cloudPendingCashEvents")) || [];
  if(!pending.length) return;
  const rows = pending.map(e=>({ store_id:cloudStoreId, id:e.id, at:e.at, type:e.type, data:e.data }));
  const { error } = await sbClient.from("cash_events").upsert(rows);
  if(error) throw error;
  await sset("pdv:cloudPendingCashEvents", []);
}

/* reconstrói {open, history} reproduzindo os eventos em ordem — mesmo
   formato que js/cashbox.js sempre usou, só a origem dos dados muda */
function reconstructCash(events){
  let open = null;
  const history = [];
  events.forEach(e=>{
    const d = e.data || {};
    if(e.type==="open"){
      open = { openedAt:e.at, operator:d.operator||"—", openingFloat:Number(d.openingFloat)||0, movements:[] };
    }else if((e.type==="sangria" || e.type==="reforco") && open){
      open.movements.push({ type:e.type, amount:Number(d.amount)||0, ts:e.at });
    }else if(e.type==="close" && open){
      history.unshift({ ...open, closedAt:e.at, expected:Number(d.expected)||0, counted:Number(d.counted)||0,
        diff:Number(d.diff)||0, salesTotal:Number(d.salesTotal)||0, salesCount:Number(d.salesCount)||0 });
      open = null;
    }
  });
  return { open, history: history.slice(0,60) };
}

/* o admin pode revogar o vínculo deste aparelho a qualquer momento
   (tabela device_links). Sem essa checagem, a próxima sincronização
   receberia tudo vazio (o RLS simplesmente para de liberar as linhas da
   empresa) e o app apagaria os dados locais como se a empresa não
   tivesse nada — em vez disso, detectamos a revogação e saímos para o
   login com aviso, preservando o storage local intacto. */
async function cloudStillLinked(){
  const { data, error } = await sbClient.from("device_links").select("store_id").maybeSingle();
  if(error) return true; // falha de rede/nuvem: não pune, tenta de novo no próximo ciclo
  return !!(data && data.store_id === cloudStoreId);
}
function cloudHandleRevoked(){
  cloudStoreId = null;
  try{
    if(state.user){ logout(); toast("Este aparelho foi desconectado da loja pela gerência.","bad"); }
  }catch(e){}
}

/* ---------- pull (nuvem → local) ----------
   Produtos e kv continuam vindo por inteiro a cada pull — catálogos e
   documentos pequenos, e enxergar o conjunto todo é o jeito mais simples
   de refletir exclusões feitas em outro aparelho. Vendas são a parte que
   cresce sem limite com o tempo (era o "megabytes por minuto" do achado
   A-05): agora são incrementais — só as mais novas que a última recebida
   por ESTA empresa, mescladas ao que o aparelho já tinha (nunca
   substituídas). Histórico muito antigo, além do que já foi baixado uma
   vez, fica só no servidor — relatórios de período longo buscam sob
   demanda quando precisarem, não a cada sincronização de rotina. */
async function cloudPull(){
  if(!cloudOn() || !navigator.onLine) return;
  if(!(await cloudStillLinked())){ cloudHandleRevoked(); return; }

  const markKey = "pdv:cloudSalesPullMark:"+cloudStoreId;
  const mark = await sget(markKey);
  const base = sbClient.from("sales").select("data,at").eq("store_id",cloudStoreId).limit(5000);
  const salesQuery = mark
    ? base.gt("at", mark).order("at",{ascending:true})   // backlog novo: mais antigo primeiro
    : base.order("at",{ascending:false});                 // primeira vez: as 5000 mais recentes

  const [pr, sl, kv, ops, ce, sn, fcCl, fcCt] = await Promise.all([
    sbClient.from("products").select("code,name,price,cost,qty,exp").eq("store_id",cloudStoreId),
    salesQuery,
    sbClient.from("kv").select("key,value").eq("store_id",cloudStoreId),
    sbClient.from("operators").select("username,name,role,can_add_stock,pass_hash").eq("store_id",cloudStoreId),
    sbClient.from("cash_events").select("type,at,data").eq("store_id",cloudStoreId),
    /* opcional: bancos ainda sem a migração da função my_store_name() ou das tabelas de fiado
       não podem derrubar login/sincronização por causa só dessas tabelas — erros aqui são tratados à parte. */
    Promise.resolve(sbClient.rpc("my_store_name")).catch(e=>({data:null, error:e})),
    Promise.resolve(sbClient.from("credito_clientes").select("*").eq("store_id",cloudStoreId)).catch(e=>({data:[], error:e})),
    Promise.resolve(sbClient.from("credito_contas").select("*").eq("store_id",cloudStoreId)).catch(e=>({data:[], error:e}))
  ]);
  const err = pr.error || sl.error || kv.error || ops.error || ce.error;
  if(err) throw err;

  // Chama RPC remota de sync fiado em segundo plano se disponível
  try{ sbClient.rpc("sync_fiado_status").catch(()=>{}); }catch(e){}

  const kvMap = {};
  (kv.data||[]).forEach(r=>{ kvMap[r.key]=r.value; });
  const salesRows = (sl.data||[]).slice().sort((a,b)=> a.at.localeCompare(b.at));

  cloudApplying = true;
  try{
    DB.products = sanitizeProducts((pr.data||[]).map(p=>({
      code:p.code, name:p.name, price:Number(p.price),
      cost:(p.cost==null?undefined:Number(p.cost)), qty:p.qty, exp:p.exp||null
    })));

    const incoming = sanitizeSales(salesRows.map(r=>r.data)) || [];
    if(incoming.length){
      const known = new Set(DB.sales.map(s=>s.id));
      incoming.forEach(s=>{ if(!known.has(s.id)){ DB.sales.push(s); known.add(s.id); } });
      DB.sales.sort((a,b)=> b.ts.localeCompare(a.ts)); // mais recente primeiro (ordem que a UI espera)
      await sset(markKey, salesRows[salesRows.length-1].at);
    }

    // usuários (gerente/caixa) vêm da tabela operators (achado A-03),
    // gerenciada só pelo console admin — nunca de kv
    DB.users = sanitizeUsers((ops.data||[]).map(o=>({
      username:o.username, name:o.name, role:o.role, canAddStock:o.can_add_stock, passHash:o.pass_hash
    })));

    if(fcCl && fcCl.data && typeof sanitizeCreditoClientes === "function"){
      DB.creditoClientes = sanitizeCreditoClientes(fcCl.data);
    }
    if(fcCt && fcCt.data && typeof sanitizeCreditoContas === "function"){
      DB.creditoContas = sanitizeCreditoContas(fcCt.data);
    }
    if(typeof syncFiadoStatusLocal === "function") syncFiadoStatusLocal();

    // caixa (achado A-06): reconstrói reproduzindo os eventos em ordem.
    const cashEvents = (ce.data||[]).slice().sort((a,b)=> a.at.localeCompare(b.at));
    if(cashEvents.length) DB.cash = reconstructCash(cashEvents);
    else if(kvMap.cash)   DB.cash = sanitizeCash(kvMap.cash) || DB.cash;

    if(kvMap.settings) applySettings(kvMap.settings);
    if(typeof sn.data === "string") settings.storeName = sn.data.trim();
    await saveProducts(); await saveSales(); await saveUsers(); await saveCash(); await saveSettings();
    await saveCreditoClientes(); await saveCreditoContas();
  }finally{ cloudApplying = false; }
  cloudReconcileSession();
  cloudRefreshUI();
  updateCloudLed("ok");
}

/* após um pull, o usuário logado NESTE aparelho pode ter sido removido ou
   ter tido papel/permissão alterados pelo console do admin — reflete isso
   imediatamente, em vez de deixar uma sessão órfã seguir operando com o
   acesso antigo até o próximo logout manual. */
function cloudReconcileSession(){
  if(!state.user) return;
  const fresh = DB.users.find(u=>u.username===state.user.username);
  if(!fresh){
    try{ logout(); toast("Seu acesso foi removido pela gerência.","bad"); }catch(e){}
    return;
  }
  state.user = fresh;
  saveSession();
  try{
    if($("operador").classList.contains("is-active")){
      $("restockBtn").style.display = canAddStock(fresh) ? "" : "none";
      $("backToGerBtn").style.display = fresh.role==="gerente" ? "" : "none";
    }else if(fresh.role!=="gerente" &&
             ($("gerente").classList.contains("is-active") || $("indicadores").classList.contains("is-active"))){
      enterApp(fresh); // papel rebaixado pelo console: sai da gerência
    }
  }catch(e){}
}

function cloudStartLoops(){
  if(cloudStartLoops.done) return;
  cloudStartLoops.done = true;
  document.addEventListener("visibilitychange", ()=>{ if(!document.hidden) cloudSync().catch(()=>{}); });
  setInterval(()=>{ if(!document.hidden) cloudSync().catch(()=>{}); }, CLOUD_PULL_MS);
}

async function cloudSync(){
  if(!cloudOn() || !navigator.onLine){
    if(!navigator.onLine && cloudEnabled()){
      updateCloudLed("bad");
    }
    return;
  }
  if(!(await cloudStillLinked())){ 
    cloudHandleRevoked(); 
    updateCloudLed("bad");
    return; 
  }
  try{ 
    await cloudPush(); 
    await cloudPull();
    updateCloudLed("ok");
  }catch(e){
    updateCloudLed("bad");
  }
}

/* re-renderiza o que estiver na tela após um pull */
function cloudRefreshUI(){
  try{
    renderSessionHeader();
    if(state.user && $("gerente").classList.contains("is-active")) renderManager();
    if(state.user && $("indicadores").classList.contains("is-active")) renderDashboard();
    if(state.user && $("operador").classList.contains("is-active")) renderCart();
    if(state.user && typeof renderFiado === "function") renderFiado();
  }catch(e){}
}
