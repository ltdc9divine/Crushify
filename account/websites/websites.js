(() => {
  "use strict";

  const notice = document.querySelector("#notice");
  const list = document.querySelector("#websites");
  const loginForm = document.querySelector("#login-form");
  const loginEmail = document.querySelector("#login-email");
  const sessionActions = document.querySelector("#session-actions");
  const accountEmail = document.querySelector("#account-email");
  const logoutButton = document.querySelector("#logout");
  let csrfToken = "";
  let rows = [];
  let storagePlans = [];
  let storageCheckoutEnabled = false;
  let renewalMonthlyRate = null;

  function setNotice(text, state = "info") {
    notice.textContent = text;
    notice.dataset.state = state;
  }

  async function api(path, options = {}) {
    const headers = new Headers(options.headers || {});
    if (options.method && options.method !== "GET") {
      headers.set("Content-Type", "application/json");
      headers.set("X-CSRF-Token", csrfToken);
    }
    const response = await fetch(`/api/v1${path}`, {
      credentials: "same-origin",
      cache: "no-store",
      ...options,
      headers,
    });
    const body = response.headers.get("content-type")?.includes("application/json")
      ? await response.json()
      : null;
    if (!response.ok) {
      const error = new Error(body?.error?.message || "Không thể hoàn tất yêu cầu.");
      error.status = response.status;
      throw error;
    }
    return body;
  }

  function showLogin(message, state = "info") {
    loginForm.hidden = false;
    sessionActions.hidden = true;
    setNotice(message, state);
  }

  function selectedAssets(card) {
    return [...card.querySelectorAll("input[data-asset]:checked")].map((input) => ({
      asset_id: input.dataset.asset,
      consent_version: "public-image-v1",
    }));
  }

  function publicationQrPath(row) {
    return `/api/v1/publications/${encodeURIComponent(row.publication_id)}/qr.svg`;
  }

  function requestQr(row, card) {
    const panel = card.querySelector("[data-qr-panel]");
    const image = card.querySelector("[data-qr-image]");
    const status = card.querySelector("[data-qr-status]");
    const download = card.querySelector('[data-action="download-qr"]');
    const retry = card.querySelector('[data-action="qr"]');
    if (!(panel instanceof HTMLElement) || !(image instanceof HTMLImageElement) ||
        !(status instanceof HTMLElement) || !(download instanceof HTMLButtonElement) ||
        !(retry instanceof HTMLButtonElement)) {
      setNotice("Không thể hiển thị mã QR cho website này.", "error");
      return;
    }
    status.textContent = "Đang tải mã QR website…";
    image.hidden = false;
    download.disabled = true;
    retry.hidden = true;
    image.removeAttribute("src");
    image.src = publicationQrPath(row);
  }

  function downloadQr(row, card) {
    const image = card.querySelector("[data-qr-image]");
    if (!(image instanceof HTMLImageElement) || !image.complete || image.naturalWidth === 0) {
      throw new Error("Hãy tải mã QR trước khi tải xuống.");
    }
    const size = 1200;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Trình duyệt không thể tạo ảnh PNG cho mã QR.");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, size, size);
    context.imageSmoothingEnabled = false;
    context.drawImage(image, 0, 0, size, size);
    const link = document.createElement("a");
    link.href = canvas.toDataURL("image/png");
    link.download = `crushify-${row.template_id}-website-qr.png`;
    document.body.append(link);
    link.click();
    link.remove();
  }

  function addText(parent, tag, value, className = "") {
    const element = document.createElement(tag);
    element.textContent = value || "";
    if (className) element.className = className;
    parent.append(element);
    return element;
  }

  function makeCard(row) {
    const card = document.createElement("article");
    card.className = "card";
    card.dataset.designId = row.design_id;
    card.dataset.publicationId = row.publication_id || "";
    addText(card, "h2", row.template_title);
    if (row.test_mode === true) {
      addText(card, "p", "ĐƠN KIỂM THỬ SEPAY — KHÔNG PHẢI GIAO DỊCH THẬT", "test-mode-badge");
    }
    const details = document.createElement("div");
    details.className = "meta";
    const detail = (label, value) => {
      const p = document.createElement("p");
      const strong = document.createElement("strong");
      strong.textContent = `${label}: `;
      p.append(strong, document.createTextNode(value || "—"));
      details.append(p);
    };
    detail("Đơn hàng", row.order_reference || "Chưa có đơn");
    detail("Thanh toán", row.payment_status || row.order_status || "Chưa thanh toán");
    detail("Website", row.publication_status || "Chưa tạo");
    detail("Phiên bản thiết kế", String(row.revision));
    if (row.storage_plan) {
      detail("Gói lưu trữ", `${row.storage_plan.title} (${row.storage_plan.status || "đang cập nhật"})`);
      if (row.storage_plan.activated_at) {
        detail("Kích hoạt lúc", new Date(row.storage_plan.activated_at).toLocaleString("vi-VN"));
      }
      if (row.storage_plan.expires_at) {
        const remaining = Math.ceil((Date.parse(row.storage_plan.expires_at) - Date.now()) / 86_400_000);
        const status = remaining <= 0 ? "Đã hết hạn" : remaining <= 7 ? "Sắp hết hạn" : "Đang hoạt động";
        detail("Trạng thái lưu trữ", status);
        detail("Hết hạn", `${new Date(row.storage_plan.expires_at).toLocaleString("vi-VN")} · ${Math.max(0, remaining)} ngày còn lại`);
      } else {
        detail("Trạng thái lưu trữ", "Trọn đời");
        detail("Thời hạn", "Trọn đời");
      }
    }
    if (row.fulfillment_status && row.fulfillment_status !== "COMPLETED") {
      detail("Xử lý đơn", row.fulfillment_status === "FAILED"
        ? "Đang chờ xử lý lại"
        : "Đang hoàn tất đơn hàng");
    }
    if (row.cleanup_pending) {
      detail("Dọn dẹp", row.deletion_requested
        ? `Website đã ngừng công khai theo yêu cầu. Nội dung, gói lưu trữ và lịch sử thanh toán được giữ nguyên; yêu cầu này không tự động hoàn tiền hoặc xóa dữ liệu vĩnh viễn.${row.media_cleanup_pending ? " Ảnh công khai còn chờ dọn dẹp." : ""}`
        : "Đang chờ xử lý lại; website đã được thu hồi khỏi công khai.");
    }
    if (row.published_at) detail("Xuất bản lúc", new Date(row.published_at).toLocaleString("vi-VN"));
    if (row.renewal_history?.length) {
      const history = document.createElement("details");
      history.className = "renewal-history";
      const summary = document.createElement("summary");
      summary.textContent = `Lịch sử gói (${row.renewal_history.length})`;
      history.append(summary);
      for (const entry of row.renewal_history) {
        const line = document.createElement("p");
        const period = entry.expires_at
          ? `hết hạn ${new Date(entry.expires_at).toLocaleDateString("vi-VN")}`
          : "trọn đời";
        line.textContent = `${entry.storage_plan_title} · ${entry.status} · kích hoạt ${new Date(entry.activated_at).toLocaleDateString("vi-VN")} · ${period}`;
        history.append(line);
      }
      card.append(history);
    }
    card.append(details);

    if (row.photo_asset_ids?.length) {
      const consentBox = document.createElement("fieldset");
      consentBox.className = "consents";
      const legend = document.createElement("legend");
      legend.textContent = "Chọn ảnh được phép công khai";
      consentBox.append(legend);
      for (const [index, assetId] of row.photo_asset_ids.entries()) {
        const option = document.createElement("div");
        option.className = "asset-option";
        const label = document.createElement("label");
        const input = document.createElement("input");
        input.type = "checkbox";
        input.dataset.asset = assetId;
        input.checked = row.consented_asset_ids?.includes(assetId) || false;
        const image = document.createElement("img");
        image.src = `/api/v1/assets/${encodeURIComponent(assetId)}`;
        image.alt = `Ảnh tải lên ${index + 1}`;
        image.loading = "lazy";
        const text = document.createElement("span");
        text.textContent = `Ảnh ${index + 1} — đồng ý hiển thị ảnh này trên website quà tặng.`;
        label.append(input, image, text);
        option.append(label);
        if (row.publication_id && row.publication_status !== "REVOKED" &&
            row.consented_asset_ids?.includes(assetId)) {
          const revokeConsent = document.createElement("button");
          revokeConsent.type = "button";
          revokeConsent.textContent = "Thu hồi";
          revokeConsent.dataset.action = "revoke-consent";
          revokeConsent.dataset.asset = assetId;
          option.append(revokeConsent);
        }
        consentBox.append(option);
      }
      card.append(consentBox);
    }

    if (row.public_url && row.publication_status === "PUBLISHED") {
      const link = document.createElement("a");
      link.className = "public-link";
      link.href = row.public_url;
      link.textContent = row.public_url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      card.append(link);
    }

    if (row.publication_id && row.publication_status === "PUBLISHED") {
      const qrPanel = document.createElement("section");
      qrPanel.className = "qr-panel";
      qrPanel.dataset.qrPanel = "";
      const figure = document.createElement("figure");
      figure.className = "qr-figure";
      const image = document.createElement("img");
      image.width = 256;
      image.height = 256;
      image.alt = `Mã QR mở website ${row.template_title}`;
      image.loading = "lazy";
      image.dataset.qrImage = "";
      const caption = document.createElement("figcaption");
      caption.textContent = "Quét để mở website quà tặng; mã QR không chứa nội dung riêng tư và không phải mã thanh toán.";
      figure.append(image, caption);
      const status = addText(qrPanel, "p", "", "qr-status");
      status.dataset.qrStatus = "";
      status.setAttribute("role", "status");
      status.setAttribute("aria-live", "polite");
      status.textContent = "Đang tải mã QR website…";
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = "Thử tải lại mã QR";
      retry.dataset.action = "qr";
      retry.hidden = true;
      const download = document.createElement("button");
      download.type = "button";
      download.textContent = "Tải QR dạng PNG";
      download.dataset.action = "download-qr";
      download.disabled = true;
      image.addEventListener("load", () => {
        status.textContent = "Mã QR mở trực tiếp website quà tặng. Bạn có thể gửi ảnh này hoặc in lên thiệp.";
        retry.hidden = true;
        retry.disabled = false;
        download.disabled = false;
      });
      image.addEventListener("error", () => {
        image.removeAttribute("src");
        status.textContent = "Không tải được mã QR website. Hãy kiểm tra kết nối rồi thử lại.";
        retry.hidden = false;
        retry.disabled = false;
        download.disabled = true;
      });
      qrPanel.append(figure, status, retry, download);
      image.src = publicationQrPath(row);
      card.append(qrPanel);
    }

    const actions = document.createElement("div");
    actions.className = "actions";
    if (row.order_id) {
      const track = document.createElement("a");
      track.className = "button";
      track.href = `/checkout/?order_id=${encodeURIComponent(row.order_id)}`;
      track.textContent = "Theo dõi đơn hàng";
      actions.append(track);
    }
    if (row.design_status === "DELETION_PENDING") {
      if (!row.deletion_requested || row.media_cleanup_pending) {
        const retryDelete = document.createElement("button");
        retryDelete.className = "danger";
        retryDelete.textContent = row.deletion_requested
          ? "Thử lại dọn ảnh công khai"
          : "Thử lại xóa thiết kế";
        retryDelete.dataset.action = "retry-delete";
        actions.append(retryDelete);
      }
    } else if (!row.cleanup_pending) {
      const edit = document.createElement("a");
      edit.className = "button";
      edit.href = `/templates/${encodeURIComponent(row.template_id)}/index.html?design=${encodeURIComponent(row.design_id)}`;
      edit.textContent = "Mở trình chỉnh sửa / xem trước";
      actions.append(edit);
      if (row.payment_status === "SUCCEEDED" && !row.publication_id) {
        const create = document.createElement("button");
        create.className = "primary";
        create.textContent = "Tạo website";
        create.dataset.action = "create";
        actions.append(create);
      }
      if (row.publication_id && row.publication_status === "UNPUBLISHED") {
        const publish = document.createElement("button");
        publish.className = "primary";
        publish.textContent = row.published_at ? "Xuất bản lại" : "Xuất bản";
        publish.dataset.action = "publish";
        actions.append(publish);
      }
      if (row.publication_id && row.publication_status === "PUBLISHED") {
        const unpublish = document.createElement("button");
        unpublish.textContent = "Gỡ website";
        unpublish.dataset.action = "unpublish";
        actions.append(unpublish);
      }
      if (row.publication_id && row.publication_status !== "REVOKED") {
        const revoke = document.createElement("button");
        revoke.className = "danger";
        revoke.textContent = "Thu hồi liên kết";
        revoke.dataset.action = "revoke";
        actions.append(revoke);
      }
      if (row.publication_id && row.publication_status !== "REVOKED" &&
          row.revision > row.published_revision) {
        const update = document.createElement("button");
        update.textContent = "Chuẩn bị bản sửa";
        update.dataset.action = "update";
        actions.append(update);
      }
      if (row.publication_id && row.publication_status === "PUBLISHED") {
        const copy = document.createElement("button");
        copy.textContent = "Sao chép liên kết";
        copy.dataset.action = "copy";
        actions.append(copy);
        const qr = document.createElement("button");
        qr.className = "primary";
        qr.textContent = "Hiển thị mã QR website";
        qr.dataset.action = "qr";
        actions.append(qr);
      }
      if (row.publication_id && row.entitlement_status !== "LIFETIME" &&
          row.publication_status !== "REVOKED" && row.publication_status !== "DELETION_PENDING") {
        const renew = document.createElement("button");
        renew.textContent = "Tạo đơn gia hạn";
        renew.dataset.action = "renew";
        if (renewalMonthlyRate !== null) {
          const label = document.createElement("label");
          label.textContent = `Số tháng gia hạn (${renewalMonthlyRate.toLocaleString("vi-VN")} VND/tháng)`;
          const months = document.createElement("input");
          months.type = "number";
          months.min = "1";
          months.step = "1";
          months.value = "1";
          months.inputMode = "numeric";
          months.dataset.months = "";
          months.setAttribute("aria-label", "Số tháng gia hạn");
          label.append(months);
          renew.disabled = !storageCheckoutEnabled;
          actions.append(label, renew);
        } else {
          const select = document.createElement("select");
          select.dataset.plan = "";
          select.setAttribute("aria-label", "Chọn gói gia hạn");
          const prompt = document.createElement("option");
          prompt.value = "";
          prompt.textContent = "Chọn gói gia hạn";
          select.append(prompt);
          for (const plan of storagePlans) {
            const option = document.createElement("option");
            option.value = plan.id;
            option.textContent = plan.available && plan.amount_minor !== null
              ? `${plan.title} · ${plan.amount_minor.toLocaleString("vi-VN")} ${plan.currency}`
              : `${plan.title} · ${plan.lifetime ? "không áp dụng gia hạn" : "chưa được cấu hình"}`;
            option.disabled = !plan.available || !storageCheckoutEnabled;
            select.append(option);
          }
          renew.disabled = !storageCheckoutEnabled || !storagePlans.some((plan) => plan.available);
          actions.append(select, renew);
        }
      }
    }
    card.append(actions);
    return card;
  }

  function render() {
    list.replaceChildren();
    if (!rows.length) {
      addText(list, "p", "Chưa có thiết kế nào trong tài khoản.", "empty");
      return;
    }
    rows.forEach((row) => list.append(makeCard(row)));
  }

  async function refresh() {
    list.setAttribute("aria-busy", "true");
    try {
      const response = await api("/publications");
      rows = response.websites || [];
      render();
      setNotice(`${rows.length} thiết kế trong tài khoản.`);
    } finally {
      list.removeAttribute("aria-busy");
    }
  }

  async function loadStoragePlans() {
    const response = await api("/storage-plans");
    storagePlans = response.plans || [];
    storageCheckoutEnabled = response.checkout_enabled === true;
    renewalMonthlyRate = Number.isSafeInteger(response.renewal_month_price_minor) &&
      response.renewal_month_price_minor > 0
      ? response.renewal_month_price_minor
      : null;
  }

  async function createRenewalOrder(row, card) {
    if (!storageCheckoutEnabled) {
      throw new Error("Tính năng tạo đơn gia hạn và thanh toán hiện chưa được bật.");
    }
    let duration;
    if (renewalMonthlyRate !== null) {
      const months = Number(card.querySelector("input[data-months]")?.value);
      if (!Number.isSafeInteger(months) || months < 1) {
        throw new Error("Hãy nhập số tháng gia hạn là số nguyên dương.");
      }
      duration = { duration_type: "monthly", hosting_months: months };
    } else {
      const storagePlanId = card.querySelector("select[data-plan]")?.value;
      if (!storagePlanId) throw new Error("Hãy chọn gói lưu trữ cần gia hạn.");
      duration = { storage_plan_id: storagePlanId };
    }
    const fingerprint = JSON.stringify({
      publicationId: row.publication_id,
      duration,
    });
    const requestKey = `crushify:renewal:${fingerprint}`;
    let idempotencyKey = sessionStorage.getItem(requestKey);
    if (!idempotencyKey) {
      idempotencyKey = crypto.randomUUID();
      sessionStorage.setItem(requestKey, idempotencyKey);
    }
    const order = await api("/orders", {
      method: "POST",
      headers: { "Idempotency-Key": idempotencyKey },
      body: JSON.stringify({
        design_id: row.design_id,
        renewal_publication_id: row.publication_id,
        ...duration,
        asset_consents: [],
      }),
    });
    sessionStorage.removeItem(requestKey);
    const amount = order.total_minor.toLocaleString("vi-VN");
    setNotice(`Đã tạo đơn ${order.order_reference} (${amount} ${order.currency}), trạng thái ${order.status}. Website chỉ được gia hạn sau khi thanh toán được xác minh.`);
    const instructions = order.payment?.instructions;
    if (instructions) {
      const box = document.createElement("section");
      box.className = "renewal-checkout";
      addText(box, "h3", "Thanh toán gia hạn");
      addText(box, "p", `Ngân hàng: ${instructions.bank_code || "—"} · Tài khoản: ${instructions.bank_account || "—"}`);
      addText(box, "p", `Chủ tài khoản: ${instructions.account_name || "—"}`);
      addText(box, "p", `Số tiền: ${instructions.amount_minor.toLocaleString("vi-VN")} ${order.currency}`);
      addText(box, "p", `Nội dung chuyển khoản: ${instructions.reference}`);
      addText(box, "p", order.payment?.provider === "MANUAL_BANK_TRANSFER"
        ? "Quản trị viên sẽ xác nhận sau khi đối chiếu tiền thực nhận; không gửi ảnh chụp thay cho giao dịch."
        : "Chỉ dùng tài khoản Test mode của SePay. Không chuyển tiền thật.");
      if (typeof instructions.qr_url === "string") {
        try {
          const qrUrl = new URL(instructions.qr_url, location.origin);
          if (qrUrl.protocol === "https:" && qrUrl.origin === "https://vietqr.app") {
            const link = document.createElement("a");
            link.href = qrUrl.href;
            link.target = "_blank";
            link.rel = "noopener noreferrer";
            link.textContent = "Mở mã QR thanh toán";
            box.append(link);
          }
        } catch {
          addText(box, "p", "Máy chủ trả về liên kết mã QR không hợp lệ. Không tạo đơn khác; hãy dùng mã tham chiếu ở trên.");
        }
      }
      card.append(box);
    } else {
      setNotice(`Đơn gia hạn ${order.order_reference} đang chờ thanh toán. Cổng thanh toán hiện chưa được bật trong môi trường này.`);
    }
    return order;
  }

  async function createPublication(row, card) {
    if (!row.order_id) throw new Error("Thiết kế chưa có đơn hàng.");
    const created = await api("/publications", {
      method: "POST",
      body: JSON.stringify({
        order_id: row.order_id,
        expected_revision: row.revision,
        asset_consents: selectedAssets(card),
      }),
    });
    setNotice("Đã tạo website ở trạng thái chưa công khai. Hãy chọn Xuất bản khi sẵn sàng.");
    return created;
  }

  async function publishPublication(row) {
    return api(`/publications/${encodeURIComponent(row.publication_id)}/publish`, {
      method: "POST",
      body: JSON.stringify({ expected_lifecycle_revision: row.lifecycle_revision }),
    });
  }

  async function unpublishPublication(row) {
    return api(`/publications/${encodeURIComponent(row.publication_id)}/unpublish`, {
      method: "POST",
      body: JSON.stringify({ expected_lifecycle_revision: row.lifecycle_revision }),
    });
  }

  async function revokePublication(row) {
    return api(`/publications/${encodeURIComponent(row.publication_id)}/revoke`, {
      method: "POST",
      body: JSON.stringify({ expected_lifecycle_revision: row.lifecycle_revision }),
    });
  }

  async function updatePublication(row, card) {
    let lifecycleRevision = row.lifecycle_revision;
    if (row.publication_status === "PUBLISHED") {
      const result = await unpublishPublication(row);
      lifecycleRevision = result.lifecycle_revision;
    }
    await api(`/publications/${encodeURIComponent(row.publication_id)}`, {
      method: "PATCH",
      body: JSON.stringify({
        expected_revision: row.revision,
        expected_lifecycle_revision: lifecycleRevision,
        asset_consents: selectedAssets(card),
      }),
    });
    setNotice("Đã lưu snapshot mới ở trạng thái chưa công khai. Xuất bản lại để người nhận thấy thay đổi.");
  }

  list.addEventListener("click", async (event) => {
    const button = event.target instanceof Element ? event.target.closest("button[data-action]") : null;
    if (!button) return;
    const card = button.closest(".card");
    const row = rows.find((item) =>
      item.design_id === card?.dataset.designId &&
      (item.publication_id || "") === (card?.dataset.publicationId || ""));
    if (!row || !(button instanceof HTMLButtonElement)) return;
    const action = button.dataset.action;
    button.disabled = true;
    try {
      if (action === "create") await createPublication(row, card);
      else if (action === "publish") await publishPublication(row);
      else if (action === "unpublish") await unpublishPublication(row);
      else if (action === "revoke") await revokePublication(row);
      else if (action === "update") await updatePublication(row, card);
      else if (action === "renew") await createRenewalOrder(row, card);
      else if (action === "qr") requestQr(row, card);
      else if (action === "download-qr") downloadQr(row, card);
      else if (action === "retry-delete") {
        await api(`/designs/${encodeURIComponent(row.design_id)}`, { method: "DELETE" });
      }
      else if (action === "revoke-consent") {
        const assetId = button.dataset.asset;
        if (!assetId) throw new Error("Không tìm thấy ảnh cần thu hồi quyền.");
        await api(`/publications/${encodeURIComponent(row.publication_id)}/assets/${encodeURIComponent(assetId)}/consent`, {
          method: "POST",
          body: JSON.stringify({}),
        });
      }
      else if (action === "copy") {
        await navigator.clipboard.writeText(row.public_url);
        setNotice("Đã sao chép liên kết website.");
      }
      if (action !== "renew" && action !== "qr" && action !== "download-qr") await refresh();
      else if (action !== "qr") button.disabled = false;
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Không thể hoàn tất yêu cầu.", "error");
      button.disabled = false;
    }
  });

  async function loadDashboard() {
    setNotice("Đang tải thiết kế và website của bạn…");
    let storageError = null;
    try {
      await loadStoragePlans();
    } catch (error) {
      storageError = error;
      storagePlans = [];
      storageCheckoutEnabled = false;
      renewalMonthlyRate = null;
    }
    try {
      await refresh();
    } catch (error) {
      list.replaceChildren();
      addText(list, "p", "Không tải được dữ liệu tài khoản. Hãy thử tải lại.", "empty");
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = "Thử tải lại";
      retry.addEventListener("click", () => void loadDashboard());
      list.append(retry);
      setNotice(error instanceof Error ? error.message : "Không tải được dữ liệu tài khoản.", "error");
      return;
    }
    if (storageError) {
      setNotice(
        `Không tải được thông tin gói lưu trữ: ${storageError instanceof Error ? storageError.message : "Lỗi không xác định"}`,
        "error",
      );
    }
  }

  loginForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!loginForm.reportValidity()) return;
    const button = loginForm.querySelector('button[type="submit"]');
    button.disabled = true;
    setNotice("Đang gửi liên kết đăng nhập…");
    try {
      await api("/customers/session", {
        method: "POST",
        body: JSON.stringify({
          email: String(loginEmail.value || "").trim(),
          return_to: "/account/websites/",
        }),
      });
      setNotice("Nếu địa chỉ có thể dùng, liên kết đăng nhập sẽ được gửi qua email.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Không gửi được liên kết đăng nhập.", "error");
    } finally {
      button.disabled = false;
    }
  });

  logoutButton.addEventListener("click", async () => {
    logoutButton.disabled = true;
    try {
      await api("/customers/session", { method: "DELETE" });
      csrfToken = "";
      loginForm.reset();
      list.replaceChildren();
      showLogin("Bạn đã đăng xuất.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Không thể đăng xuất.", "error");
    } finally {
      logoutButton.disabled = false;
    }
  });

  async function start() {
    const params = new URLSearchParams(location.hash.slice(1));
    const searchParams = new URLSearchParams(location.search);
    const token = params.get("magic_token") || searchParams.get("magic_token");
    if (token) {
      history.replaceState(null, "", "/account/websites/");
      try {
        await api("/customers/session/verify", {
          method: "POST",
          body: JSON.stringify({ token }),
        });
      } catch (error) {
        showLogin(
          error instanceof Error ? error.message : "Liên kết đăng nhập không hợp lệ hoặc đã hết hạn.",
          "error",
        );
        return;
      }
    }

    let customer;
    try {
      customer = await api("/customers/me");
    } catch (error) {
      if (error?.status === 401) {
        showLogin("Đăng nhập để xem thiết kế và website của bạn.");
      } else {
        setNotice(error instanceof Error ? error.message : "Không thể xác minh phiên đăng nhập.", "error");
      }
      return;
    }
    csrfToken = customer.csrf_token || "";
    if (!csrfToken) {
      setNotice("Phiên đăng nhập chưa sẵn sàng. Hãy tải lại trang hoặc đăng nhập lại.", "error");
      return;
    }
    loginForm.hidden = true;
    sessionActions.hidden = false;
    accountEmail.textContent = customer.email || "";
    await loadDashboard();
  }

  void start();
})();
