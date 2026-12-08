"use strict";
/* ================================================================
   CONFIRMAÇÃO (sheet reutilizável)
   ================================================================ */
let confirmCb=null;
function askConfirm(title,msg,onYes,yesLabel){
  $("confirmTitle").textContent=title;
  $("confirmMsg").textContent=msg;
  $("confirmYes").textContent=yesLabel||"Confirmar";
  confirmCb=onYes;
  $("confirmModal").classList.add("show");
}
function closeConfirm(){ $("confirmModal").classList.remove("show"); confirmCb=null; }

/* ================================================================
   TECLADO MANUAL
   ================================================================ */
let manualBuf="";
function openManual(){ manualBuf=""; updateManual(); $("manualModal").classList.add("show"); }
function closeManual(){ $("manualModal").classList.remove("show"); }
function updateManual(){
  const d=$("manualDisplay");
  if(manualBuf){ d.textContent=manualBuf; d.classList.remove("empty"); }
  else{ d.textContent="código do produto"; d.classList.add("empty"); }
}


/* Mantém o foco dentro da janela visível, inclusive quando há outra por baixo. */
function wireModalFocus(){
  const modals=[...document.querySelectorAll("#app > .modal")];
  const topFirst=[...modals].reverse();
  const screens=[...document.querySelectorAll("#app > .screen")];
  const returnTargets=new WeakMap();
  let active=null;

  const observer=new MutationObserver(()=>{
    const next=topFirst.find(modal=>modal.classList.contains("show"))||null;
    if(next===active) return;
    const previous=active;
    const focused=document.activeElement;
    if(next && !returnTargets.has(next)) returnTargets.set(next,focused);
    const returning=previous && returnTargets.get(previous);

    screens.forEach(screen=>{ screen.inert=!!next; });
    modals.forEach(modal=>{ modal.inert=!!next && next!==modal; });
    active=next;

    modals.filter(modal=>!modal.classList.contains("show")).forEach(modal=>returnTargets.delete(modal));
    if(returning?.getClientRects().length && !returning.closest("[inert]") && !returning.disabled){
      returning.focus({preventScroll:true});
    }else if(next && !next.contains(document.activeElement)){
      next.focus({preventScroll:true});
    }
  });
  modals.forEach(modal=>{
    modal.tabIndex=-1;
    observer.observe(modal,{attributes:true,attributeFilter:["class"]});
  });
}
