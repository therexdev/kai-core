"use strict";
const USD = require("../core/lib/koin-network/purchase-quote");
const LIMITS = require("../core/lib/koin-network/purchase-limits");
const AMOUNT=5000000000n, CREDITS=100000000n, COEFFICIENT="2000000";
async function verify(deployment,args,{now,version,packs,account}) {
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(version) || typeof account !== "string") throw Error("Fixed purchase identity is missing");
  const q = await USD.verify(deployment,args,{now,version});
  const n = BigInt(q.amount)/AMOUNT;
  if (q.account!==account || q.usd_per_koin!==COEFFICIENT || n<1n || n>1000n || BigInt(q.amount)!==n*AMOUNT || BigInt(q.credits)!==n*CREDITS ||
      (packs!==undefined && (!Number.isSafeInteger(packs) || BigInt(packs)!==n))) throw Error("Fixed purchase does not match the selected KOIN pack");
  LIMITS.assertNative(q.amount,COEFFICIENT);
  return q;
}
function packAtoms(packs){if(!Number.isSafeInteger(packs)||packs<1||packs>1000)throw Error("Choose a whole number of credit packs.");return {amount:String(BigInt(packs)*AMOUNT),credits:String(BigInt(packs)*CREDITS)};}
module.exports={verify,packAtoms};
