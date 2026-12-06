const { onCall, HttpsError } = require("firebase-functions/v2/https");
const {
  onDocumentCreated,
  onDocumentUpdated,
} = require("firebase-functions/v2/firestore");
const { setGlobalOptions } = require("firebase-functions/v2");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const cloudinary = require("cloudinary").v2;

admin.initializeApp();

const db = admin.firestore();
const serverTimestamp = () => admin.firestore.FieldValue.serverTimestamp();
const FieldValue = admin.firestore.FieldValue;

setGlobalOptions({
  region: "asia-northeast3",
  maxInstances: 10,
});

// ============================================================
// ORDER CREATION (server-side pricing, coupon and delivery fee)
// ============================================================

const orders = require("./orders");

exports.createOrder = orders.createOrder;
exports.cancelUnpaidOrder = orders.cancelUnpaidOrder;

// ============================================================
// SHARE LINKS (public product pages: /r/<id> and /p/<id>)
// File name in the repo: functions/listing.js
// ============================================================

const listing = require("./listing");

exports.getResellerListing = listing.getResellerListing;
exports.getProductListing = listing.getProductListing;
exports.downloadApp = listing.downloadApp;
exports.getPublicStore = listing.getPublicStore;
Object.assign(exports, require("./sharePage"));
// ============================================================
// VIDEO COUNTERS + PUBLIC PROFILES (likes, views, comments, shares)
// File name in the repo: functions/counters.js
// ============================================================

Object.assign(exports, require("./counters"));

// ============================================================
// WATCH & EARN (reward claims -> points)
// File name in the repo: functions/rewards.js
// ============================================================

Object.assign(exports, require("./rewards"));
Object.assign(exports, require("./games"));

Object.assign(exports, require("./cloudinary_functions"));
Object.assign(exports, require("./shop"));
Object.assign(exports, require("./push"));
Object.assign(exports, require("./emailcode"));
// Return / refund money flow (buyer refund + payout take-back).
// File name in the repo: functions/returns.js
Object.assign(exports, require("./returns"));
// ============================================================
// CLOUDINARY SECRETS
// ============================================================

const cloudinaryApiKey = defineSecret("CLOUDINARY_API_KEY");
const cloudinaryApiSecret = defineSecret("CLOUDINARY_API_SECRET");

const CLOUDINARY_CLOUD_NAME = "hut6g3w7";

// ============================================================
// HELPERS
// ============================================================

function requireAuth(request) {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError("unauthenticated", "You must be logged in.");
  }

  return request.auth.uid;
}

function requireAdmin(request) {
  const uid = requireAuth(request);

  const email = request.auth.token.email || "";

  if (
    email.toLowerCase() !== "miamdarif010@gmail.com" ||
    request.auth.token.email_verified !== true
  ) {
    throw new HttpsError("permission-denied", "Admin access required.");
  }

  return uid;
}

// Extracts Cloudinary public_id from a delivery URL.
function extractCloudinaryPublicId(url) {
  try {
    const uri = new URL(url);
    const path = uri.pathname;

    const uploadIndex = path.indexOf("/upload/");
    if (uploadIndex === -1) return null;

    let rest = path.substring(uploadIndex + "/upload/".length);

    const segments = rest.split("/");

    if (segments.length > 1 && /^[a-z]{1,3}_/.test(segments[0])) {
      segments.shift();
    }

    rest = segments.join("/");

    rest = rest.replace(/^v\d+\//, "");

    rest = rest.replace(/\.[^./]+$/, "");

    return rest || null;
  } catch (e) {
    return null;
  }
}

// ============================================================
// HEALTH CHECK
// ============================================================

exports.healthCheck = onCall(async () => {
  return {
    success: true,
    message: "BuyNova Functions are working.",
    region: "asia-northeast3",
    timestamp: new Date().toISOString(),
  };
});

// ============================================================
// WALLET TRANSACTION LISTENER
// ============================================================

exports.onWalletTransactionCreated = onDocumentCreated(
  "users/{userId}/walletTransactions/{transactionId}",
  async (event) => {
    const snapshot = event.data;

    if (!snapshot) {
      return;
    }

    const data = snapshot.data();

    // Do not log the whole document: it holds phone / account numbers.
    console.log(
      "Wallet transaction created:",
      event.params.userId,
      event.params.transactionId,
      data.type,
      data.source,
      data.amount
    );

    return null;
  }
);

// ============================================================
// GET WALLET BALANCE
// ============================================================

exports.getWalletBalance = onCall(async (request) => {
  const uid = requireAuth(request);

  const userSnapshot = await db.collection("users").doc(uid).get();

  if (!userSnapshot.exists) {
    throw new HttpsError("not-found", "User account not found.");
  }

  const userData = userSnapshot.data() || {};

  const rawBalance = userData.cashBalance ?? userData.walletBalance ?? 0;

  const balance = Number(rawBalance) || 0;

  return {
    success: true,
    balance: balance,
    cashBalance: balance,
    currency: "BDT",
  };
});

// ============================================================
// APPROVE WALLET TRANSACTION
// ============================================================

exports.approveWalletTransaction = onCall(async (request) => {
  requireAdmin(request);

  const { userId, transactionId } = request.data || {};

  if (!userId || !transactionId) {
    throw new HttpsError(
      "invalid-argument",
      "userId and transactionId are required."
    );
  }

  const transactionRef = db
    .collection("users")
    .doc(userId)
    .collection("walletTransactions")
    .doc(transactionId);

  const result = await db.runTransaction(async (transaction) => {
    const transactionSnapshot = await transaction.get(transactionRef);

    if (!transactionSnapshot.exists) {
      throw new HttpsError("not-found", "Wallet transaction not found.");
    }

    const transactionData = transactionSnapshot.data() || {};

    if (transactionData.status === "approved") {
      return {
        alreadyApproved: true,
      };
    }

    if (transactionData.status === "rejected") {
      throw new HttpsError(
        "failed-precondition",
        "This transaction has already been rejected."
      );
    }

    const userRef = db.collection("users").doc(userId);

    const userSnapshot = await transaction.get(userRef);

    if (!userSnapshot.exists) {
      throw new HttpsError("not-found", "User account not found.");
    }

    const userData = userSnapshot.data() || {};

    const currentBalance = Number(
      userData.cashBalance ?? userData.walletBalance ?? 0
    );

    const amount = Number(transactionData.amount ?? 0);

    if (amount <= 0) {
      throw new HttpsError(
        "invalid-argument",
        "Invalid wallet transaction amount."
      );
    }

    // Withdrawals (debit) reduce the balance, deposits (credit) add to it.
    const isDebit = transactionData.type === "debit";

    if (!isDebit && transactionData.type !== "credit") {
      throw new HttpsError(
        "invalid-argument",
        "Unknown wallet transaction type."
      );
    }

    if (!Number.isFinite(currentBalance)) {
      throw new HttpsError("failed-precondition", "Invalid wallet balance.");
    }

    if (isDebit && currentBalance < amount) {
      throw new HttpsError(
        "failed-precondition",
        "Insufficient wallet balance for this withdrawal."
      );
    }

    // A bKash/Nagad/Rocket/Bank TrxID can pay only ONE deposit, ever.
    // (Reads must happen before the writes below.)
    let usedTrxRef = null;

    if (!isDebit) {
      const trxKey = String(transactionData.trxId || "")
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, "");

      if (trxKey.length < 6) {
        throw new HttpsError(
          "invalid-argument",
          "This deposit has no valid TrxID."
        );
      }

      usedTrxRef = db.collection("usedDepositTrxIds").doc(trxKey);

      const usedTrxSnapshot = await transaction.get(usedTrxRef);

      if (usedTrxSnapshot.exists) {
        throw new HttpsError(
          "failed-precondition",
          "This TrxID was already used for another approved deposit."
        );
      }
    }

    const newBalance = isDebit
      ? currentBalance - amount
      : currentBalance + amount;

    transaction.update(userRef, {
      cashBalance: newBalance,
      walletBalance: newBalance,
      updatedAt: serverTimestamp(),
    });

    if (usedTrxRef) {
      transaction.set(usedTrxRef, {
        userId: userId,
        transactionId: transactionId,
        amount: amount,
        createdAt: serverTimestamp(),
      });
    }

    transaction.update(transactionRef, {
      status: "approved",
      balanceBefore: currentBalance,
      balanceAfter: newBalance,
      approvedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    return {
      alreadyApproved: false,
      newBalance,
    };
  });

  await db
    .collection("users")
    .doc(userId)
    .collection("notifications")
    .add({
      title: "Wallet Updated",
      message: "Your BuyNova Wallet transaction has been approved.",
      type: "wallet",
      read: false,
      isRead: false,
      createdAt: serverTimestamp(),
    });

  return {
    success: true,
    ...result,
  };
});

// ============================================================
// REJECT WALLET TRANSACTION
// ============================================================

exports.rejectWalletTransaction = onCall(async (request) => {
  requireAdmin(request);

  const { userId, transactionId, reason } = request.data || {};

  if (!userId || !transactionId) {
    throw new HttpsError(
      "invalid-argument",
      "userId and transactionId are required."
    );
  }

  const transactionRef = db
    .collection("users")
    .doc(userId)
    .collection("walletTransactions")
    .doc(transactionId);

  await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(transactionRef);

    if (!snapshot.exists) {
      throw new HttpsError("not-found", "Wallet transaction not found.");
    }

    const data = snapshot.data() || {};

    if (data.status === "rejected") {
      return;
    }

    if (data.status === "approved") {
      throw new HttpsError(
        "failed-precondition",
        "An approved transaction cannot be rejected."
      );
    }

    transaction.update(transactionRef, {
      status: "rejected",
      rejectionReason: reason || "Rejected by admin.",
      rejectedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });

  await db
    .collection("users")
    .doc(userId)
    .collection("notifications")
    .add({
      title: "Wallet Transaction Rejected",
      message: reason || "Your BuyNova Wallet transaction was rejected.",
      type: "wallet",
      read: false,
      isRead: false,
      createdAt: serverTimestamp(),
    });

  return {
    success: true,
    message: "Wallet transaction rejected.",
  };
});

// ============================================================
// PLACE WALLET ORDER
// ============================================================

exports.placeWalletOrder = onCall(async (request) => {
  const uid = requireAuth(request);

  const { orderId } = request.data || {};

  if (!orderId) {
    throw new HttpsError("invalid-argument", "orderId is required.");
  }

  const userRef = db.collection("users").doc(uid);

  const orderRef = db.collection("orders").doc(orderId);

  const result = await db.runTransaction(async (transaction) => {
    const userSnapshot = await transaction.get(userRef);

    if (!userSnapshot.exists) {
      throw new HttpsError("not-found", "User account not found.");
    }

    const orderSnapshot = await transaction.get(orderRef);

    if (!orderSnapshot.exists) {
      throw new HttpsError("not-found", "Order not found.");
    }

    const sellerOrdersSnapshot = await transaction.get(
      db.collection("seller_orders").where("orderId", "==", orderId)
    );

    const resellerOrdersSnapshot = await transaction.get(
      db.collection("reseller_orders").where("orderId", "==", orderId)
    );

    const orderData = orderSnapshot.data() || {};

    const orderUserId = orderData.userId ?? orderData.customerId;

    if (orderUserId !== uid) {
      throw new HttpsError(
        "permission-denied",
        "You cannot pay for this order."
      );
    }

    if (orderData.paymentMethod !== "BuyNova Wallet") {
      throw new HttpsError(
        "failed-precondition",
        "This order is not using BuyNova Wallet."
      );
    }

    if (String(orderData.orderStatus || "").toLowerCase() === "cancelled") {
      throw new HttpsError(
        "failed-precondition",
        "This order has been cancelled."
      );
    }

    if (orderData.paymentStatus === "paid") {
      return {
        alreadyPaid: true,
        transactionId: orderData.walletTransactionId || null,
        newBalance: null,
      };
    }

    const totalAmount = Number(
      orderData.grandTotal ?? orderData.total ?? orderData.totalAmount ?? 0
    );

    if (!Number.isFinite(totalAmount) || totalAmount <= 0) {
      throw new HttpsError("failed-precondition", "Invalid order amount.");
    }

    const userData = userSnapshot.data() || {};

    const balanceBefore = Number(
      userData.cashBalance ?? userData.walletBalance ?? 0
    );

    if (!Number.isFinite(balanceBefore)) {
      throw new HttpsError("failed-precondition", "Invalid wallet balance.");
    }

    if (balanceBefore < totalAmount) {
      throw new HttpsError(
        "failed-precondition",
        "Insufficient wallet balance."
      );
    }

    const balanceAfter = balanceBefore - totalAmount;

    const walletTransactionRef = userRef.collection("walletTransactions").doc();

    transaction.set(walletTransactionRef, {
      type: "debit",
      source: "order_payment",
      status: "approved",
      amount: totalAmount,
      currency: "BDT",
      orderId: orderId,
      balanceBefore: balanceBefore,
      balanceAfter: balanceAfter,
      description: `Payment for BuyNova order ${orderId}`,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    transaction.update(userRef, {
      cashBalance: balanceAfter,
      walletBalance: balanceAfter,
      updatedAt: serverTimestamp(),
    });

    transaction.update(orderRef, {
      paymentStatus: "paid",
      paymentMethod: "BuyNova Wallet",
      walletPaid: true,
      walletTransactionId: walletTransactionRef.id,
      walletPaidAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    for (const sellerDoc of sellerOrdersSnapshot.docs) {
      transaction.update(sellerDoc.ref, {
        paymentStatus: "paid",
        paymentMethod: "BuyNova Wallet",
        walletTransactionId: walletTransactionRef.id,
        updatedAt: serverTimestamp(),
      });
    }

    for (const resellerDoc of resellerOrdersSnapshot.docs) {
      transaction.update(resellerDoc.ref, {
        paymentStatus: "paid",
        paymentMethod: "BuyNova Wallet",
        walletTransactionId: walletTransactionRef.id,
        updatedAt: serverTimestamp(),
      });
    }

    const notificationRef = userRef.collection("notifications").doc();

    transaction.set(notificationRef, {
      title: "Payment Successful",
      message: `৳${totalAmount.toFixed(
        2
      )} was paid from your BuyNova Wallet for order ${orderId}.`,
      type: "order_payment",
      orderId: orderId,
      amount: totalAmount,
      currency: "BDT",
      read: false,
      isRead: false,
      createdAt: serverTimestamp(),
    });

    return {
      alreadyPaid: false,
      transactionId: walletTransactionRef.id,
      newBalance: balanceAfter,
      amountPaid: totalAmount,
    };
  });

  return {
    success: true,
    ...result,
  };
});

// ============================================================
// ORDER STATUS SYNC + WALLET REFUND ON CANCEL
// ============================================================

const STATUS_RANK = {
  placed: 0,
  confirmed: 1,
  processing: 2,
  shipped: 3,
  delivered: 4,
  returned: 5,
  refunded: 6,
};

function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function statusRank(status) {
  const rank = STATUS_RANK[status];

  return rank === undefined ? 0 : rank;
}


// Money of a reseller order lives in reseller_private (reseller side) so the
// seller and the customer cannot read it. Server code merges it back here.
// Old, not yet migrated orders still have the fields on the order itself.
async function withResellerPrivate(transaction, collectionName, subOrderId, sub) {
  if (collectionName !== "reseller_orders") return sub;

  const snap = await transaction.get(
    db.collection("reseller_private").doc(subOrderId)
  );

  return snap.exists ? { ...sub, ...(snap.data() || {}) } : sub;
}

async function refundCancelledSubOrder(orderId, collectionName, subOrderId) {
  const orderRef = db.collection("orders").doc(orderId);

  const subRef = db.collection(collectionName).doc(subOrderId);

  await db.runTransaction(async (transaction) => {
    const orderSnap = await transaction.get(orderRef);

    if (!orderSnap.exists) return;

    const subSnap = await transaction.get(subRef);

    if (!subSnap.exists) return;

    const sellerOrdersSnap = await transaction.get(
      db.collection("seller_orders").where("orderId", "==", orderId)
    );

    const resellerOrdersSnap = await transaction.get(
      db.collection("reseller_orders").where("orderId", "==", orderId)
    );

    const order = orderSnap.data() || {};

    const sub = await withResellerPrivate(
      transaction,
      collectionName,
      subOrderId,
      subSnap.data() || {}
    );

    const paymentStatus = String(order.paymentStatus || "");

    if (
      order.paymentMethod !== "BuyNova Wallet" ||
      (paymentStatus !== "paid" && paymentStatus !== "partially_refunded")
    ) {
      return;
    }

    const userId = order.userId || order.customerId;

    if (!userId) return;

    const userRef = db.collection("users").doc(userId);

    const userSnap = await transaction.get(userRef);

    if (!userSnap.exists) return;

    const refundedIds = Array.isArray(order.refundedSubOrderIds)
      ? order.refundedSubOrderIds
      : [];

    const key = `${collectionName}:${subOrderId}`;

    if (refundedIds.includes(key)) {
      return;
    }

    const orderSubtotal = Number(order.subtotal) || 0;

    const discount = Number(order.discount) || 0;

    const deliveryFee = Number(order.deliveryFee) || 0;

    const grandTotal = Number(order.grandTotal ?? order.total) || 0;

    const subBase =
      collectionName === "reseller_orders"
        ? Number(sub.sellingTotal) || 0
        : Number(sub.subtotal ?? sub.sellerSubtotal) || 0;

    let share = subBase;

    if (orderSubtotal > 0 && discount > 0) {
      share =
        subBase * (1 - Math.min(discount, orderSubtotal) / orderSubtotal);
    }

    // The buyer service fee belongs to its own sub-order, so it is refunded
    // together with that sub-order (the last cancel refunds whatever is left).
    share += Number(sub.serviceFeeShare) || 0;

    const allSubOrders = [
      ...sellerOrdersSnap.docs,
      ...resellerOrdersSnap.docs,
    ];

    const allCancelled =
      allSubOrders.length > 0 &&
      allSubOrders.every(
        (d) =>
          String((d.data() || {}).orderStatus || "").toLowerCase() ===
          "cancelled"
      );

    const alreadyRefundedTotal = Number(order.walletRefundedTotal) || 0;

    const deliveryAlreadyRefunded = order.deliveryFeeRefunded === true;

    const maxRefundable = roundMoney(grandTotal - alreadyRefundedTotal);

    let refundAmount = share;

    let refundsDeliveryFee = false;

    if (allCancelled && !deliveryAlreadyRefunded && deliveryFee > 0) {
      refundAmount += deliveryFee;

      refundsDeliveryFee = true;
    }

    if (allCancelled && refundedIds.length + 1 >= allSubOrders.length) {
      refundAmount = maxRefundable;

      refundsDeliveryFee = true;
    }

    refundAmount = roundMoney(refundAmount);

    if (refundAmount > maxRefundable) {
      refundAmount = maxRefundable;
    }

    if (refundAmount <= 0) {
      return;
    }

    const userData = userSnap.data() || {};

    const balanceBefore = Number(
      userData.cashBalance ?? userData.walletBalance ?? 0
    );

    if (!Number.isFinite(balanceBefore)) {
      return;
    }

    const balanceAfter = roundMoney(balanceBefore + refundAmount);

    const newRefundedTotal = roundMoney(alreadyRefundedTotal + refundAmount);

    const fullyRefunded =
      newRefundedTotal >= roundMoney(grandTotal) - 0.005;

    const walletTransactionRef = userRef.collection("walletTransactions").doc();

    transaction.set(walletTransactionRef, {
      type: "credit",
      source: "order_refund",
      status: "approved",
      amount: refundAmount,
      currency: "BDT",
      currencySymbol: "৳",
      userId: userId,
      orderId: orderId,
      subOrderId: subOrderId,
      subOrderCollection: collectionName,
      balanceBefore: balanceBefore,
      balanceAfter: balanceAfter,
      description: `Refund for cancelled order ${orderId}`,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    transaction.update(userRef, {
      cashBalance: balanceAfter,
      walletBalance: balanceAfter,
      updatedAt: serverTimestamp(),
    });

    transaction.update(orderRef, {
      walletRefundedTotal: newRefundedTotal,
      refundedSubOrderIds: [...refundedIds, key],
      deliveryFeeRefunded:
        deliveryAlreadyRefunded || refundsDeliveryFee,
      paymentStatus: fullyRefunded
        ? "refunded"
        : "partially_refunded",
      updatedAt: serverTimestamp(),
    });

    transaction.update(subRef, {
      paymentStatus: "refunded",
      refundedAmount: refundAmount,
      updatedAt: serverTimestamp(),
    });

    const notificationRef = userRef.collection("notifications").doc();

    transaction.set(notificationRef, {
      title: "Order Refund",
      message: `৳${refundAmount.toFixed(
        2
      )} was refunded to your BuyNova Wallet for cancelled order ${orderId}.`,
      type: "order_refund",
      orderId: orderId,
      amount: refundAmount,
      currency: "BDT",
      read: false,
      isRead: false,
      createdAt: serverTimestamp(),
    });
  });
}

async function syncMainOrderStatus(orderId) {
  const orderRef = db.collection("orders").doc(orderId);

  const [orderSnap, sellerSnap, resellerSnap] = await Promise.all([
    orderRef.get(),
    db.collection("seller_orders").where("orderId", "==", orderId).get(),
    db.collection("reseller_orders").where("orderId", "==", orderId).get(),
  ]);

  if (!orderSnap.exists) {
    return;
  }

  const statuses = [...sellerSnap.docs, ...resellerSnap.docs].map((d) =>
    String((d.data() || {}).orderStatus || "placed").toLowerCase()
  );

  if (statuses.length === 0) {
    return;
  }

  const active = statuses.filter((s) => s !== "cancelled");

  let newStatus = "cancelled";

  if (active.length > 0) {
    newStatus = active.reduce(
      (lowest, s) => (statusRank(s) < statusRank(lowest) ? s : lowest),
      active[0]
    );
  }

  const currentStatus = String(
    (orderSnap.data() || {}).orderStatus || "placed"
  ).toLowerCase();

  if (currentStatus === newStatus) {
    return;
  }

  await orderRef.update({
    orderStatus: newStatus,
    updatedAt: serverTimestamp(),
  });
}

// ============================================================
// PAYOUT ON DELIVERY (seller earning / reseller profit)
// ============================================================
//
// seller_orders   : seller gets sellerEarning (subtotal - discount share)
// reseller_orders : supplier (seller) gets supplierEarning,
//                   reseller gets resellerProfit (already after discount)
//
// BuyNova commission: ONE percentage, platformSettings/monetization ->
// commissionPercent (e.g. 2 = 2%). Admin can change it any time; the
// rate in force at delivery time is used. Missing or 0 = no commission.
// The commission is taken from whoever sells the product:
//   normal seller -> from the seller's earning
//   reseller      -> from the reseller's profit
// The supplier of a reseller product gets the full supplier price.
//
// Wallet orders are paid out automatically when delivered.
// Cash on Delivery orders are paid out only when Admin calls
// retrySubOrderPayout (the cash must reach BuyNova first).
// Every sub-order is paid at most once (payoutDone flag).

function percentValue(value) {
  return Math.min(100, Math.max(0, Number(value) || 0));
}

// The BuyNova admin wallet receives every commission and the buyer service
// fee. Its uid is looked up once from the admin e-mail and then cached.
const ADMIN_EMAIL = "miamdarif010@gmail.com";

let adminUidCache = "";

async function getAdminUid() {
  if (adminUidCache) return adminUidCache;

  try {
    const user = await admin.auth().getUserByEmail(ADMIN_EMAIL);

    adminUidCache = user.uid;
  } catch (error) {
    console.error("Admin wallet lookup failed:", error);
  }

  return adminUidCache;
}

async function payoutDeliveredSubOrder(
  collectionName,
  subOrderId,
  options = {}
) {
  const allowCod = options.allowCod === true;

  const subRef = db.collection(collectionName).doc(subOrderId);

  const configRef = db.collection("platformSettings").doc("monetization");

  const adminUid = await getAdminUid();

  return db.runTransaction(async (transaction) => {
    const subSnap = await transaction.get(subRef);

    if (!subSnap.exists) {
      return { paid: false, reason: "not-found" };
    }

    const sub = await withResellerPrivate(
      transaction,
      collectionName,
      subOrderId,
      subSnap.data() || {}
    );

    if (sub.payoutDone === true) {
      return { paid: false, reason: "already-paid" };
    }

    if (String(sub.orderStatus || "").toLowerCase() !== "delivered") {
      return { paid: false, reason: "not-delivered" };
    }

    const isWallet = sub.paymentMethod === "BuyNova Wallet";

    if (isWallet && sub.paymentStatus !== "paid") {
      return { paid: false, reason: "wallet-not-paid" };
    }

    if (!isWallet && !allowCod) {
      return { paid: false, reason: "cod-needs-admin" };
    }

    const configSnap = await transaction.get(configRef);

    const config = configSnap.exists ? configSnap.data() || {} : {};

    const commissionPercent = percentValue(config.commissionPercent);

    const payees = [];

    if (collectionName === "reseller_orders") {
      payees.push({
        uid: sub.sellerId,
        role: "seller",
        source: "supplier_payout",
        gross: roundMoney(sub.supplierEarning ?? sub.supplierTotal),
        percent: 0,
      });

      payees.push({
        uid: sub.entrepreneurUid,
        role: "reseller",
        source: "reseller_profit",
        gross: roundMoney(sub.resellerProfit ?? sub.profit),
        percent: commissionPercent,
      });
    } else {
      payees.push({
        uid: sub.sellerId,
        role: "seller",
        source: "sale_earning",
        gross: roundMoney(
          sub.sellerEarning ??
            (Number(sub.subtotal ?? sub.sellerSubtotal) || 0) -
              (Number(sub.discountShare) || 0)
        ),
        percent: commissionPercent,
      });
    }

    // Firestore transactions: every read must come before any write.
    const wallets = new Map();

    for (const payee of payees) {
      const uid = typeof payee.uid === "string" ? payee.uid : "";

      if (!uid || wallets.has(uid)) continue;

      const ref = db.collection("users").doc(uid);

      const snap = await transaction.get(ref);

      const data = snap.exists ? snap.data() || {} : {};

      wallets.set(uid, {
        ref,
        exists: snap.exists,
        balance: Number(data.cashBalance ?? data.walletBalance ?? 0),
        changed: false,
      });
    }

    // The admin wallet is read here too (all reads before any write).
    if (adminUid && !wallets.has(adminUid)) {
      const ref = db.collection("users").doc(adminUid);

      const snap = await transaction.get(ref);

      const data = snap.exists ? snap.data() || {} : {};

      wallets.set(adminUid, {
        ref,
        exists: snap.exists,
        balance: Number(data.cashBalance ?? data.walletBalance ?? 0),
        changed: false,
      });
    }

    const paidTo = [];

    let totalCommission = 0;

    for (const payee of payees) {
      const wallet = wallets.get(payee.uid);

      if (!wallet || !wallet.exists) {
        console.warn(
          "Payout skipped, user not found:",
          collectionName,
          subOrderId,
          payee.role,
          payee.uid
        );
        continue;
      }

      if (!(payee.gross > 0)) continue;

      if (!Number.isFinite(wallet.balance)) {
        throw new HttpsError("failed-precondition", "Invalid wallet balance.");
      }

      const commission = roundMoney((payee.gross * payee.percent) / 100);

      const net = roundMoney(payee.gross - commission);

      const balanceBefore = wallet.balance;

      const balanceAfter = roundMoney(balanceBefore + net);

      wallet.balance = balanceAfter;

      wallet.changed = true;

      transaction.set(wallet.ref.collection("walletTransactions").doc(), {
        type: "credit",
        source: payee.source,
        status: "approved",
        amount: net,
        grossAmount: payee.gross,
        commissionAmount: commission,
        commissionPercent: payee.percent,
        currency: "BDT",
        currencySymbol: "৳",
        userId: payee.uid,
        orderId: sub.orderId || null,
        subOrderId: subOrderId,
        subOrderCollection: collectionName,
        balanceBefore: balanceBefore,
        balanceAfter: balanceAfter,
        description: `Earning for delivered order ${sub.orderId || subOrderId}`,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      transaction.set(wallet.ref.collection("notifications").doc(), {
        title: "Earning Received",
        message: `৳${net.toFixed(2)} was added to your BuyNova Wallet for delivered order ${sub.orderId || subOrderId}.`,
        type: "order_earning",
        orderId: sub.orderId || null,
        amount: net,
        currency: "BDT",
        read: false,
        isRead: false,
        createdAt: serverTimestamp(),
      });

      if (commission > 0) {
        totalCommission = roundMoney(totalCommission + commission);

        transaction.set(
          db
            .collection("buyNovaProfitLedger")
            .doc(`${subOrderId}_${payee.role}`),
          {
            uid: payee.uid,
            role: payee.role,
            orderId: sub.orderId || null,
            subOrderId: subOrderId,
            subOrderCollection: collectionName,
            source: "order_commission",
            category: "commission",
            amount: commission,
            profitAmount: commission,
            commissionPercent: payee.percent,
            currency: "BDT",
            currencySymbol: "৳",
            createdAt: serverTimestamp(),
          }
        );
      }

      paidTo.push({ uid: payee.uid, role: payee.role, amount: net });
    }

    // ---- BuyNova income: seller/reseller commission + buyer service fee ----
    const serviceFee = roundMoney(sub.serviceFeeShare);

    if (serviceFee > 0) {
      transaction.set(
        db.collection("buyNovaProfitLedger").doc(`${subOrderId}_service_fee`),
        {
          orderId: sub.orderId || null,
          subOrderId: subOrderId,
          subOrderCollection: collectionName,
          source: "buyer_service_fee",
          category: "service_fee",
          amount: serviceFee,
          profitAmount: serviceFee,
          currency: "BDT",
          currencySymbol: "৳",
          createdAt: serverTimestamp(),
        }
      );
    }

    const adminIncome = roundMoney(totalCommission + serviceFee);

    const adminWallet = adminUid ? wallets.get(adminUid) : null;

    if (adminIncome > 0) {
      if (!adminWallet || !adminWallet.exists) {
        console.warn(
          "Admin income not credited, admin wallet missing:",
          collectionName,
          subOrderId,
          adminIncome
        );
      } else if (!Number.isFinite(adminWallet.balance)) {
        throw new HttpsError("failed-precondition", "Invalid admin wallet.");
      } else {
        const adminBefore = adminWallet.balance;

        const adminAfter = roundMoney(adminBefore + adminIncome);

        adminWallet.balance = adminAfter;

        adminWallet.changed = true;

        adminWallet.income = roundMoney(
          (adminWallet.income || 0) + adminIncome
        );

        transaction.set(
          adminWallet.ref
            .collection("walletTransactions")
            .doc(`commission_${subOrderId}`),
          {
            type: "credit",
            source: "commission",
            status: "approved",
            amount: adminIncome,
            commissionAmount: totalCommission,
            serviceFeeAmount: serviceFee,
            currency: "BDT",
            currencySymbol: "৳",
            userId: adminUid,
            orderId: sub.orderId || null,
            subOrderId: subOrderId,
            subOrderCollection: collectionName,
            balanceBefore: adminBefore,
            balanceAfter: adminAfter,
            description: `BuyNova income for delivered order ${sub.orderId || subOrderId}`,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          }
        );
      }
    }

    for (const wallet of wallets.values()) {
      if (!wallet.changed) continue;

      const update = {
        cashBalance: wallet.balance,
        walletBalance: wallet.balance,
        updatedAt: serverTimestamp(),
      };

      if (wallet.income > 0) {
        update.totalCommissionEarned = admin.firestore.FieldValue.increment(
          wallet.income
        );
      }

      transaction.update(wallet.ref, update);
    }

    transaction.update(subRef, {
      payoutDone: true,
      payoutAt: serverTimestamp(),
      payoutMode: isWallet ? "wallet_auto" : "admin_cod",
      updatedAt: serverTimestamp(),
    });

    return { paid: true, paidTo };
  });
}

// Admin: pay out a delivered sub-order now. Use this for Cash on Delivery
// orders after the cash has reached BuyNova, or to retry a failed payout.
exports.retrySubOrderPayout = onCall(async (request) => {
  requireAdmin(request);

  const { collectionName, subOrderId } = request.data || {};

  if (
    !["seller_orders", "reseller_orders"].includes(collectionName) ||
    typeof subOrderId !== "string" ||
    !subOrderId ||
    subOrderId.includes("/")
  ) {
    throw new HttpsError(
      "invalid-argument",
      "collectionName (seller_orders or reseller_orders) and subOrderId are required."
    );
  }

  const result = await payoutDeliveredSubOrder(collectionName, subOrderId, {
    allowCod: true,
  });

  return { success: true, ...result };
});

// Admin, run ONCE after deploying the privacy split: moves the money of old
// reseller orders out of reseller_orders into reseller_private (reseller) and
// reseller_supplier (seller), then removes it from the order itself.
// Safe to run again (finished orders are skipped).
exports.migrateResellerPrivacy = onCall(
  { timeoutSeconds: 540 },
  async (request) => {
    requireAdmin(request);

    const MONEY = [
      "sellingTotal",
      "supplierTotal",
      "supplierEarning",
      "couponDiscount",
      "discountShare",
      "resellerProfit",
      "profit",
      "serviceFeeShare",
    ];

    const snap = await db.collection("reseller_orders").get();

    let migrated = 0;

    for (const doc of snap.docs) {
      const d = doc.data() || {};

      const hasMoney = MONEY.some((k) => d[k] !== undefined);

      if (!hasMoney) continue;

      const items = Array.isArray(d.items) ? d.items : [];

      const batch = db.batch();

      const privData = { ...d };
      delete privData.paymentMethod;
      delete privData.paymentStatus;
      delete privData.orderStatus;
      delete privData.customerName;
      delete privData.customerPhone;
      delete privData.address;
      delete privData.deliveryZone;
      privData.items = items;
      privData.resellerOrderId = doc.id;

      batch.set(db.collection("reseller_private").doc(doc.id), privData, {
        merge: true,
      });

      batch.set(
        db.collection("reseller_supplier").doc(doc.id),
        {
          orderId: d.orderId || null,
          resellerOrderId: doc.id,
          sellerId: d.sellerId || null,
          items: items.map((i) => ({
            productId: i.productId || null,
            name: i.name || "",
            quantity: Number(i.quantity) || 1,
            price: Number(i.supplierPrice) || 0,
            total: roundMoney(
              (Number(i.supplierPrice) || 0) * (Number(i.quantity) || 1)
            ),
            size: i.size ?? null,
            color: i.color ?? null,
            imageUrl: i.imageUrl || "",
          })),
          supplierTotal: Number(d.supplierTotal) || 0,
          supplierEarning: Number(d.supplierEarning ?? d.supplierTotal) || 0,
          currency: "BDT",
          createdAt: d.createdAt || serverTimestamp(),
        },
        { merge: true }
      );

      const clean = {};

      for (const k of MONEY) clean[k] = admin.firestore.FieldValue.delete();

      clean.items = items.map((i) => ({
        productId: i.productId || null,
        name: i.name || "",
        quantity: Number(i.quantity) || 1,
        size: i.size ?? null,
        color: i.color ?? null,
        imageUrl: i.imageUrl || "",
        supplierProductId: i.supplierProductId || null,
      }));

      batch.update(doc.ref, clean);

      await batch.commit();

      migrated++;
    }

    return { success: true, migrated };
  }
);

const STOCK_PATH = /^(products|Products)\/[^/]+$/;

// Cancelled order: the reserved stock goes back to the product (once).
async function restoreStockForSubOrder(collectionName, subOrderId) {
  const subRef = db.collection(collectionName).doc(subOrderId);

  await db.runTransaction(async (transaction) => {
    const subSnap = await transaction.get(subRef);

    if (!subSnap.exists) return;

    const sub = subSnap.data() || {};

    if (sub.stockRestored === true || sub.salesCounted === true) return;

    const list = (Array.isArray(sub.stockReserved) ? sub.stockReserved : []).filter(
      (r) => r && r.field && STOCK_PATH.test(String(r.path)) && Number(r.qty) > 0
    );

    if (!list.length) return;

    const snaps = [];

    for (const r of list) {
      snaps.push(await transaction.get(db.doc(r.path)));
    }

    snaps.forEach((s, i) => {
      if (s.exists) {
        transaction.update(s.ref, {
          [list[i].field]: FieldValue.increment(Number(list[i].qty)),
        });
      }
    });

    transaction.update(subRef, { stockRestored: true });
  });
}

// Delivered order: the sale is counted on the product (once).
// products.soldCount + salesCount (the seller pages read salesCount),
// and for a reseller order also the reseller's own listing.
async function countSaleForSubOrder(collectionName, subOrderId) {
  const subRef = db.collection(collectionName).doc(subOrderId);

  await db.runTransaction(async (transaction) => {
    const subSnap = await transaction.get(subRef);

    if (!subSnap.exists) return;

    const sub = subSnap.data() || {};

    if (sub.salesCounted === true || sub.stockRestored === true) return;

    const list = (Array.isArray(sub.stockReserved) ? sub.stockReserved : []).filter(
      (r) => r && STOCK_PATH.test(String(r.path)) && Number(r.qty) > 0
    );

    const productSnaps = [];

    for (const r of list) {
      productSnaps.push(await transaction.get(db.doc(r.path)));
    }

    const listingSnaps = [];

    if (collectionName === "reseller_orders") {
      const items = Array.isArray(sub.items) ? sub.items : [];

      for (const item of items) {
        const id = String((item || {}).productId || "");

        if (!id || id.includes("/")) continue;

        const snap = await transaction.get(
          db.collection("reseller_products").doc(id)
        );

        listingSnaps.push({ snap, qty: Number(item.quantity) || 0 });
      }
    }

    productSnaps.forEach((s, i) => {
      if (!s.exists) return;

      const qty = Number(list[i].qty);

      transaction.update(s.ref, {
        soldCount: FieldValue.increment(qty),
        salesCount: FieldValue.increment(qty),
      });
    });

    listingSnaps.forEach(({ snap, qty }) => {
      if (snap.exists && qty > 0) {
        transaction.update(snap.ref, { salesCount: FieldValue.increment(qty) });
      }
    });

    transaction.update(subRef, { salesCounted: true });
  });
}

async function handleSubOrderStatusChange(event, collectionName) {
  const before =
    event.data &&
    event.data.before &&
    event.data.before.data();

  const after =
    event.data &&
    event.data.after &&
    event.data.after.data();

  if (!before || !after) {
    return null;
  }

  const beforeStatus = String(
    before.orderStatus || "placed"
  ).toLowerCase();

  const afterStatus = String(
    after.orderStatus || "placed"
  ).toLowerCase();

  if (beforeStatus === afterStatus) {
    return null;
  }

  const orderId = after.orderId;

  const subOrderId = event.params.subOrderId;

  if (!orderId) {
    return null;
  }

  // Tell the buyer (server side, so nobody can forge a notification).
  try {
    const customerId = String(after.customerId || "");
    const titles = {
      confirmed: "Order Confirmed",
      processing: "Order Processing",
      shipped: "Order Shipped",
      delivered: "Order Delivered",
      cancelled: "Order Cancelled",
    };
    const messages = {
      confirmed: "Your order has been confirmed by the seller.",
      processing: "Your order is now being prepared.",
      shipped: "Your order has been shipped.",
      delivered: "Your order has been delivered successfully.",
      cancelled: "Your order has been cancelled by the seller.",
    };

    const firstImage =
      Array.isArray(after.items) &&
      after.items[0] &&
      typeof after.items[0].imageUrl === "string" &&
      after.items[0].imageUrl.indexOf("https://") === 0
        ? after.items[0].imageUrl
        : "";
    const firstItem = Array.isArray(after.items) && after.items[0]
      ? String(after.items[0].name || "").slice(0, 60)
      : "";
    if (firstItem) {
      for (const k of Object.keys(messages)) {
        messages[k] = `${messages[k].replace(/\.$/, "")}: ${firstItem}`;
      }
    }

    if (customerId && titles[afterStatus]) {
      await db
        .collection("users")
        .doc(customerId)
        .collection("notifications")
        .add({
          title: titles[afterStatus],
          message: messages[afterStatus],
          type: ["shipped", "delivered", "cancelled"].includes(afterStatus)
            ? afterStatus
            : "order",
          orderId: String(orderId),
          orderStatus: afterStatus,
          ...(firstImage ? { imageUrl: firstImage } : {}),
          isRead: false,
          createdAt: serverTimestamp(),
        });
    }
  } catch (error) {
    console.error("Buyer notification failed for", orderId, error);
  }

  if (afterStatus === "cancelled") {
    try {
      await restoreStockForSubOrder(collectionName, subOrderId);
    } catch (error) {
      console.error("Stock restore failed for", collectionName, subOrderId, error);
    }

    try {
      await refundCancelledSubOrder(
        orderId,
        collectionName,
        subOrderId
      );
    } catch (error) {
      console.error(
        "Refund failed for",
        collectionName,
        subOrderId,
        "order",
        orderId,
        error
      );
    }
  }

  if (afterStatus === "delivered") {
    try {
      await countSaleForSubOrder(collectionName, subOrderId);
    } catch (error) {
      console.error("Sale count failed for", collectionName, subOrderId, error);
    }

    try {
      await payoutDeliveredSubOrder(collectionName, subOrderId);
    } catch (error) {
      console.error(
        "Payout failed for",
        collectionName,
        subOrderId,
        error
      );
    }
  }

  try {
    await syncMainOrderStatus(orderId);
  } catch (error) {
    console.error(
      "Main order status sync failed for",
      orderId,
      error
    );
  }

  return null;
}

// Tell the seller / reseller when a NEW order arrives (server side).
async function notifyNewSubOrder(event, kind) {
  const d = event.data && event.data.data();
  if (!d) return null;

  const first = Array.isArray(d.items) && d.items[0] ? d.items[0] : {};
  const name = String(first.name || "a product").slice(0, 60);
  const qty = Number(first.quantity) || 1;
  const orderId = String(d.orderId || "");

  const targets = [];
  if (kind === "seller_orders") {
    if (d.sellerId) targets.push([String(d.sellerId), "New Order"]);
  } else {
    if (d.entrepreneurUid) {
      targets.push([String(d.entrepreneurUid), "New Reseller Order"]);
    }
    if (d.sellerId) targets.push([String(d.sellerId), "New Order to Ship"]);
  }

  for (const [uid, title] of targets) {
    try {
      await db
        .collection("users")
        .doc(uid)
        .collection("notifications")
        .add({
          title,
          message: `${name} x${qty} - please check your orders.`,
          type: "new_order",
          orderId,
          ...(first.imageUrl && String(first.imageUrl).indexOf("https://") === 0
            ? { imageUrl: String(first.imageUrl) }
            : {}),
          isRead: false,
          createdAt: serverTimestamp(),
        });
    } catch (error) {
      console.error("New order notification failed", uid, error);
    }
  }
  return null;
}

exports.onSellerOrderCreated = onDocumentCreated(
  "seller_orders/{subOrderId}",
  (event) => notifyNewSubOrder(event, "seller_orders")
);

exports.onResellerOrderCreated = onDocumentCreated(
  "reseller_orders/{subOrderId}",
  (event) => notifyNewSubOrder(event, "reseller_orders")
);

exports.onSellerOrderStatusChanged = onDocumentUpdated(
  "seller_orders/{subOrderId}",
  (event) =>
    handleSubOrderStatusChange(
      event,
      "seller_orders"
    )
);

exports.onResellerOrderStatusChanged = onDocumentUpdated(
  "reseller_orders/{subOrderId}",
  (event) =>
    handleSubOrderStatusChange(
      event,
      "reseller_orders"
    )
);

// ============================================================
// SELLER / RESELLER MEMBERSHIP REGISTRATION FEE
// ============================================================
//
// Server-side membership payment.
//
// IMPORTANT:
// - Client never decides the membership fee.
// - Admin controls the fee from:
//     platformSettings/monetization
// - Seller and Reseller use the same BuyNova Wallet.
// - Free campaign can make the registration fee ৳0.
// - Successful membership payment is recorded in:
//     users/{uid}/membershipPayments
// - BuyNova revenue is recorded privately in:
//     buyNovaProfitLedger
//
// Supported roles:
//     seller
//     reseller
// ============================================================

const MEMBERSHIP_CONFIG_PATH =
  "platformSettings/monetization";

function membershipRoleName(role) {
  if (role === "seller") {
    return "Seller";
  }

  if (role === "reseller") {
    return "Reseller";
  }

  return null;
}

function timestampToDate(value) {
  if (!value) {
    return null;
  }

  if (value instanceof Date) {
    return value;
  }

  if (typeof value.toDate === "function") {
    return value.toDate();
  }

  return null;
}

function isMembershipFreeCampaignActive(config) {
  if (config.freeCampaignEnabled !== true) {
    return false;
  }

  const start = timestampToDate(
    config.freeCampaignStart
  );

  const end = timestampToDate(
    config.freeCampaignEnd
  );

  if (!start || !end) {
    return false;
  }

  const now = new Date();

  return now >= start && now <= end;
}

function getMembershipFee(config, role) {
  if (role === "seller") {
    return Math.max(
      0,
      Number(config.sellerMembershipFee ?? 1000) || 0
    );
  }

  if (role === "reseller") {
    return Math.max(
      0,
      Number(config.resellerMembershipFee ?? 1000) || 0
    );
  }

  return 0;
}

exports.payMembershipRegistrationFee = onCall(
  async (request) => {
    const uid = requireAuth(request);

    const data = request.data || {};

    const role =
      typeof data.role === "string"
        ? data.role.trim().toLowerCase()
        : "";

    const roleName = membershipRoleName(role);

    if (!roleName) {
      throw new HttpsError(
        "invalid-argument",
        "Invalid membership role. Use seller or reseller."
      );
    }

    const configRef = db
      .collection("platformSettings")
      .doc("monetization");

    const userRef = db
      .collection("users")
      .doc(uid);

    const result = await db.runTransaction(
      async (transaction) => {
        // ------------------------------------------------------
        // READ CONFIG
        // ------------------------------------------------------

        const configSnapshot =
          await transaction.get(configRef);

        if (!configSnapshot.exists) {
          throw new HttpsError(
            "not-found",
            "BuyNova membership pricing configuration was not found."
          );
        }

        const config =
          configSnapshot.data() || {};

        // ------------------------------------------------------
        // READ USER
        // ------------------------------------------------------

        const userSnapshot =
          await transaction.get(userRef);

        if (!userSnapshot.exists) {
          throw new HttpsError(
            "not-found",
            "User account not found."
          );
        }

        const userData =
          userSnapshot.data() || {};

        // ------------------------------------------------------
        // CHECK CURRENT MEMBERSHIP STATUS
        // ------------------------------------------------------

        const currentStatus =
          role === "seller"
            ? String(
                userData.sellerStatus || "none"
              ).toLowerCase()
            : String(
                userData.entrepreneurStatus || "none"
              ).toLowerCase();

        if (currentStatus === "approved") {
          throw new HttpsError(
            "already-exists",
            `${roleName} membership is already approved.`
          );
        }

        // ------------------------------------------------------
        // PREVENT DOUBLE PAYMENT
        // ------------------------------------------------------

        const alreadyPaid =
          role === "seller"
            ? userData.sellerRegistrationFeePaid === true
            : userData.entrepreneurRegistrationFeePaid ===
              true;

        if (alreadyPaid) {
          // Rejected earlier: let the user apply again, no second fee.
          if (currentStatus === "rejected") {
            const reapply = {
              updatedAt: serverTimestamp(),
              membershipUpdatedAt: serverTimestamp(),
            };
            if (role === "seller") {
              reapply.sellerStatus = "pending";
              reapply.sellerRequestedAt = serverTimestamp();
            } else {
              reapply.entrepreneurStatus = "pending";
              reapply.entrepreneurRequestedAt = serverTimestamp();
            }
            transaction.update(userRef, reapply);
            return {
              reapplied: true,
              paymentId: null,
              role: role,
              roleName: roleName,
              amount: 0,
              currency: "BDT",
              balanceBefore: null,
              balanceAfter: null,
              pricingPlan: "reapply",
              freeCampaign: false,
              walletTransactionId: null,
            };
          }
          throw new HttpsError(
            "already-exists",
            `${roleName} membership registration fee has already been paid.`
          );
        }

        // ------------------------------------------------------
        // CALCULATE FEE SERVER-SIDE
        // ------------------------------------------------------

        const freeCampaignActive =
          isMembershipFreeCampaignActive(config);

        const configuredFee =
          getMembershipFee(config, role);

        const membershipFee =
          freeCampaignActive
            ? 0
            : configuredFee;

        const pricingPlan =
          freeCampaignActive
            ? "free_campaign"
            : "standard";

        // ------------------------------------------------------
        // CURRENT WALLET BALANCE
        // ------------------------------------------------------

        const currentBalance = Number(
          userData.cashBalance ??
            userData.walletBalance ??
            0
        );

        if (
          !Number.isFinite(currentBalance) ||
          currentBalance < 0
        ) {
          throw new HttpsError(
            "failed-precondition",
            "Invalid BuyNova Wallet balance."
          );
        }

        if (membershipFee > currentBalance) {
          throw new HttpsError(
            "failed-precondition",
            `Insufficient BuyNova Wallet balance. ${roleName} membership fee is ৳${membershipFee.toFixed(
              2
            )}.`
          );
        }

        const balanceBefore =
          currentBalance;

        const balanceAfter =
          balanceBefore - membershipFee;

        // ------------------------------------------------------
        // PAYMENT ID
        // ------------------------------------------------------

        const paymentRef = userRef
          .collection("membershipPayments")
          .doc();

        const paymentId =
          paymentRef.id;

        // ------------------------------------------------------
        // WALLET TRANSACTION
        // ------------------------------------------------------

        let walletTransactionId =
          null;

        if (membershipFee > 0) {
          const walletTransactionRef =
            userRef
              .collection("walletTransactions")
              .doc();

          walletTransactionId =
            walletTransactionRef.id;

          transaction.set(
            walletTransactionRef,
            {
              type: "debit",
              source:
                "membership_registration",
              status: "approved",
              amount: membershipFee,
              currency: "BDT",
              currencySymbol: "৳",
              membershipRole: role,
              membershipRoleName: roleName,
              paymentId: paymentId,
              balanceBefore:
                balanceBefore,
              balanceAfter:
                balanceAfter,
              description:
                `BuyNova ${roleName} membership registration fee`,
              createdAt:
                serverTimestamp(),
              updatedAt:
                serverTimestamp(),
            }
          );
        }

        // ------------------------------------------------------
        // MEMBERSHIP PAYMENT RECORD
        // ------------------------------------------------------

        transaction.set(
          paymentRef,
          {
            paymentId: paymentId,
            uid: uid,
            role: role,
            roleName: roleName,
            amount: membershipFee,
            currency: "BDT",
            currencySymbol: "৳",
            status: "approved",
            paymentMethod:
              membershipFee > 0
                ? "BuyNova Wallet"
                : "Free Campaign",
            pricingPlan:
              pricingPlan,
            freeCampaign:
              freeCampaignActive,
            walletTransactionId:
              walletTransactionId,
            balanceBefore:
              balanceBefore,
            balanceAfter:
              balanceAfter,
            createdAt:
              serverTimestamp(),
            paidAt:
              serverTimestamp(),
            updatedAt:
              serverTimestamp(),
          }
        );

        // ------------------------------------------------------
        // USER MEMBERSHIP STATUS
        // ------------------------------------------------------

        const membershipUpdate = {
          updatedAt:
            serverTimestamp(),

          membershipUpdatedAt:
            serverTimestamp(),

          membershipPricingPlan:
            pricingPlan,

          membershipRegistrationFeePaid:
            true,

          membershipRegistrationFeeAmount:
            membershipFee,

          membershipPaymentId:
            paymentId,

          membershipPaidAt:
            serverTimestamp(),
        };

        if (role === "seller") {
          membershipUpdate.sellerStatus =
            "pending";

          membershipUpdate.sellerRequestedAt =
            serverTimestamp();

          membershipUpdate.sellerRegistrationFeePaid =
            true;

          membershipUpdate.sellerRegistrationFeeAmount =
            membershipFee;

          membershipUpdate.sellerMembershipPaymentId =
            paymentId;

          membershipUpdate.sellerMembershipPaidAt =
            serverTimestamp();
        } else {
          membershipUpdate.entrepreneurStatus =
            "pending";

          membershipUpdate.entrepreneurRequestedAt =
            serverTimestamp();

          membershipUpdate.entrepreneurRegistrationFeePaid =
            true;

          membershipUpdate.entrepreneurRegistrationFeeAmount =
            membershipFee;

          membershipUpdate.entrepreneurMembershipPaymentId =
            paymentId;

          membershipUpdate.entrepreneurMembershipPaidAt =
            serverTimestamp();
        }

        if (membershipFee > 0) {
          membershipUpdate.cashBalance =
            balanceAfter;

          membershipUpdate.walletBalance =
            balanceAfter;
        }

        transaction.update(
          userRef,
          membershipUpdate
        );

        // ------------------------------------------------------
        // BUY NOVA PROFIT LEDGER
        // ------------------------------------------------------
        //
        // Admin-only collection.
        // Client cannot write to this collection.
        //
        // Free campaign produces ৳0 BuyNova revenue.
        // ------------------------------------------------------

        const profitLedgerRef =
          db
            .collection("buyNovaProfitLedger")
            .doc(paymentId);

        transaction.set(
          profitLedgerRef,
          {
            paymentId: paymentId,
            uid: uid,
            role: role,
            roleName: roleName,
            source:
              "membership_registration",
            category:
              "registration_fee",
            amount: membershipFee,
            profitAmount:
              membershipFee,
            currency: "BDT",
            currencySymbol: "৳",
            pricingPlan:
              pricingPlan,
            freeCampaign:
              freeCampaignActive,
            walletTransactionId:
              walletTransactionId,
            createdAt:
              serverTimestamp(),
          }
        );

        return {
          paymentId:
            paymentId,

          role:
            role,

          roleName:
            roleName,

          amount:
            membershipFee,

          currency:
            "BDT",

          balanceBefore:
            balanceBefore,

          balanceAfter:
            balanceAfter,

          pricingPlan:
            pricingPlan,

          freeCampaign:
            freeCampaignActive,

          walletTransactionId:
            walletTransactionId,
        };
      }
    );

    // ----------------------------------------------------------
    // USER NOTIFICATION
    // ----------------------------------------------------------

    try {
      await userRef
        .collection("notifications")
        .add({
          title:
            `${result.roleName} Application Submitted`,

          message:
            result.reapplied
              ? `Your ${result.roleName} application was submitted again. No new fee was charged. It is now pending Admin approval.`
              : result.amount > 0
              ? `৳${result.amount.toFixed(
                  2
                )} membership registration fee paid successfully. Your ${result.roleName} application is now pending Admin approval.`
              : `Your ${result.roleName} membership registration was submitted under the free campaign. Your application is now pending Admin approval.`,

          type:
            "membership",

          membershipRole:
            result.role,

          paymentId:
            result.paymentId,

          amount:
            result.amount,

          currency:
            "BDT",

          read:
            false,

          createdAt:
            serverTimestamp(),
        });
    } catch (notificationError) {
      console.error(
        "Membership notification failed:",
        notificationError
      );
    }

    return {
      success:
        true,

      message:
        `${result.roleName} membership application submitted successfully.`,

      ...result,
    };
  }
);

// ============================================================
// ADMIN DELETE USER
// ============================================================
// IMPORTANT:
// This is a server-side privileged operation.
//
// Only:
//     miamdarif010@gmail.com
//
// can call this function.
//
// It deletes:
// 1. Firebase Authentication account
// 2. users/{uid} document + subcollections
// 3. Products owned by seller
// 4. Seller videos owned by seller
// 5. Reseller products owned by entrepreneur/reseller
// 6. Seller orders owned by seller
// 7. Reseller orders owned by reseller
// 8. Orders where the user is the customer/buyer
//
// The operation is intentionally NOT based on client-side
// Firestore permissions.
// ============================================================

async function deleteQueryDocuments(query) {
  const snapshot = await query.get();

  if (snapshot.empty) {
    return 0;
  }

  let deleted = 0;

  for (const document of snapshot.docs) {
    try {
      await db.recursiveDelete(document.ref);

      deleted++;
    } catch (error) {
      console.error(
        "Failed to delete document:",
        document.ref.path,
        error
      );

      throw error;
    }
  }

  return deleted;
}

async function deleteUserSubcollections(userRef) {
  const subcollections =
    await userRef.listCollections();

  let deleted = 0;

  for (const collectionRef of subcollections) {
    try {
      await db.recursiveDelete(collectionRef);

      deleted++;
    } catch (error) {
      console.error(
        "Failed to delete subcollection:",
        collectionRef.path,
        error
      );

      throw error;
    }
  }

  return deleted;
}

exports.adminDeleteUser = onCall(
  { timeoutSeconds: 540, memory: "512MiB" },
  async (request) => {
    // ========================================================
    // ADMIN ONLY
    // ========================================================

    requireAdmin(request);

    const data = request.data || {};

    const uid =
      typeof data.uid === "string"
        ? data.uid.trim()
        : "";

    if (!uid) {
      throw new HttpsError(
        "invalid-argument",
        "User UID is required."
      );
    }

    // Prevent accidental deletion of the Admin account
    // through this function.
    if (uid === request.auth.uid) {
      throw new HttpsError(
        "failed-precondition",
        "The Admin account cannot be deleted from the Admin Panel."
      );
    }

    console.log(
      "Admin delete requested for user:",
      uid
    );

    // ========================================================
    // CHECK AUTH USER
    // ========================================================

    let authUser = null;

    try {
      authUser =
        await admin.auth().getUser(uid);
    } catch (error) {
      if (error.code !== "auth/user-not-found") {
        console.error(
          "Failed to get Firebase Auth user:",
          error
        );

        throw new HttpsError(
          "internal",
          "Unable to find the Firebase Authentication account."
        );
      }
    }

    // ========================================================
    // USER DOCUMENT
    // ========================================================

    const userRef =
      db.collection("users").doc(uid);

    const userSnapshot =
      await userRef.get();

    const userData =
      userSnapshot.exists
        ? userSnapshot.data() || {}
        : {};

    const userEmail = (
      userData.email ||
      authUser?.email ||
      ""
    )
      .toString()
      .trim()
      .toLowerCase();

    const sellerCode = (
      userData.sellerCode || ""
    )
      .toString()
      .trim();

    const entrepreneurCode = (
      userData.entrepreneurCode || ""
    )
      .toString()
      .trim();

    // ========================================================
    // DELETE TOP-LEVEL PRODUCTS
    // ========================================================

    let deletedProducts = 0;

    deletedProducts +=
      await deleteQueryDocuments(
        db
          .collection("products")
          .where("sellerId", "==", uid)
      );

    // Some older product records may use sellerUid.
    deletedProducts +=
      await deleteQueryDocuments(
        db
          .collection("products")
          .where("sellerUid", "==", uid)
      );

    // ========================================================
    // DELETE SELLER VIDEOS
    // ========================================================

    let deletedSellerVideos = 0;

    deletedSellerVideos +=
      await deleteQueryDocuments(
        db
          .collection("sellerVideos")
          .where("sellerId", "==", uid)
      );

    deletedSellerVideos +=
      await deleteQueryDocuments(
        db
          .collection("sellerVideos")
          .where("sellerUid", "==", uid)
      );

    // ========================================================
    // DELETE RESELLER PRODUCTS
    // ========================================================

    let deletedResellerProducts = 0;

    deletedResellerProducts +=
      await deleteQueryDocuments(
        db
          .collection("reseller_products")
          .where(
            "entrepreneurId",
            "==",
            uid
          )
      );

    deletedResellerProducts +=
      await deleteQueryDocuments(
        db
          .collection("reseller_products")
          .where(
            "entrepreneurUid",
            "==",
            uid
          )
      );

    deletedResellerProducts +=
      await deleteQueryDocuments(
        db
          .collection("reseller_products")
          .where(
            "userId",
            "==",
            uid
          )
      );

    // Delete by entrepreneur email only when the email
    // belongs to this exact user.
    if (userEmail) {
      deletedResellerProducts +=
        await deleteQueryDocuments(
          db
            .collection("reseller_products")
            .where(
              "entrepreneurEmail",
              "==",
              userEmail
            )
        );
    }

    // ========================================================
    // DELETE SELLER ORDERS
    // ========================================================

    let deletedSellerOrders = 0;

    deletedSellerOrders +=
      await deleteQueryDocuments(
        db
          .collection("seller_orders")
          .where("sellerId", "==", uid)
      );

    deletedSellerOrders +=
      await deleteQueryDocuments(
        db
          .collection("seller_orders")
          .where("sellerUid", "==", uid)
      );

    // ========================================================
    // DELETE RESELLER ORDERS
    // ========================================================

    let deletedResellerOrders = 0;

    deletedResellerOrders +=
      await deleteQueryDocuments(
        db
          .collection("reseller_orders")
          .where(
            "entrepreneurId",
            "==",
            uid
          )
      );

    deletedResellerOrders +=
      await deleteQueryDocuments(
        db
          .collection("reseller_orders")
          .where(
            "entrepreneurUid",
            "==",
            uid
          )
      );

    deletedResellerOrders +=
      await deleteQueryDocuments(
        db
          .collection("reseller_orders")
          .where(
            "resellerId",
            "==",
            uid
          )
      );

    deletedResellerOrders +=
      await deleteQueryDocuments(
        db
          .collection("reseller_orders")
          .where(
            "userId",
            "==",
            uid
          )
      );

    await deleteQueryDocuments(
      db
        .collection("reseller_private")
        .where("entrepreneurUid", "==", uid)
    );

    // ========================================================
    // DELETE MAIN CUSTOMER ORDERS
    // ========================================================
    //
    // IMPORTANT:
    // Main orders are deleted only when the user is recorded
    // as the actual customer/buyer.
    //
    // We do NOT delete orders merely because a seller or
    // reseller is involved with them.
    // ========================================================

    let deletedCustomerOrders = 0;

    deletedCustomerOrders +=
      await deleteQueryDocuments(
        db
          .collection("orders")
          .where(
            "userId",
            "==",
            uid
          )
      );

    deletedCustomerOrders +=
      await deleteQueryDocuments(
        db
          .collection("orders")
          .where(
            "customerId",
            "==",
            uid
          )
      );

    deletedCustomerOrders +=
      await deleteQueryDocuments(
        db
          .collection("orders")
          .where(
            "buyerId",
            "==",
            uid
          )
      );

    // ========================================================
    // DELETE USER SUBCOLLECTIONS
    // ========================================================

    let deletedUserSubcollections = 0;

    if (userSnapshot.exists) {
      deletedUserSubcollections =
        await deleteUserSubcollections(
          userRef
        );

      // Finally delete users/{uid}.
      await userRef.delete();
    }

    // ========================================================
    // DELETE FIREBASE AUTH ACCOUNT
    // ========================================================

    let authDeleted = false;

    if (authUser) {
      try {
        await admin.auth().deleteUser(uid);

        authDeleted = true;
      } catch (error) {
        console.error(
          "Firebase Auth deletion failed:",
          error
        );

        // Firestore data was already removed.
        // Tell the Admin clearly that Auth deletion failed.
        throw new HttpsError(
          "internal",
          "User data was deleted, but Firebase Authentication account deletion failed. Check Cloud Functions logs."
        );
      }
    }

    // ========================================================
    // RESULT
    // ========================================================

    console.log(
      "User deletion completed:",
      {
        uid,
        sellerCode,
        entrepreneurCode,
        deletedProducts,
        deletedSellerVideos,
        deletedResellerProducts,
        deletedSellerOrders,
        deletedResellerOrders,
        deletedCustomerOrders,
        deletedUserSubcollections,
        authDeleted,
      }
    );

    return {
      success: true,
      message:
        "BuyNova user account deleted successfully.",
      uid: uid,
      authDeleted: authDeleted,
      firestoreUserDeleted:
        userSnapshot.exists,
      deletedProducts:
        deletedProducts,
      deletedSellerVideos:
        deletedSellerVideos,
      deletedResellerProducts:
        deletedResellerProducts,
      deletedSellerOrders:
        deletedSellerOrders,
      deletedResellerOrders:
        deletedResellerOrders,
      deletedCustomerOrders:
        deletedCustomerOrders,
      deletedUserSubcollections:
        deletedUserSubcollections,
    };
  }
);
