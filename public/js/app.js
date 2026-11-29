const productForm = document.getElementById("productForm");
const tableBody   = document.getElementById("productTableBody");
const feedback    = document.getElementById("feedback");
const recordCount = document.getElementById("recordCount");
const formTitle   = document.getElementById("formTitle");
const submitBtn   = document.getElementById("submitBtn");
const resetBtn    = document.getElementById("resetBtn");
const imageInput  = document.getElementById("imageInput");
const imageDialog = document.getElementById("imageDialog");
const dialogImg   = document.getElementById("dialogImg");
const dialogTitle = document.getElementById("dialogTitle");

const loginView   = document.getElementById("loginView");
const appView     = document.getElementById("appView");
const loginForm   = document.getElementById("loginForm");
const loginError  = document.getElementById("loginError");
const headerUser  = document.getElementById("headerUser");
const userLabel   = document.getElementById("userLabel");

const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
let imageTarget = null; // product whose photo is being uploaded

let editingId = null;   // product_id being edited, or null when adding a new product
let currentProducts = [];

function statusClass(status) {
    if (status === "In Stock")  return "status-in-stock";
    if (status === "Low Stock") return "status-low-stock";
    return "status-out-of-stock";
}

function showFeedback(message, type) {
    feedback.textContent = message;
    feedback.className = "feedback " + type;
    feedback.hidden = false;
}

// Every API call goes through here: an expired or missing login sends the user back to the login page.
async function api(url, options) {
    const res = await fetch(url, options);
    if (res.status === 401) showLogin("Your session has ended. Please log in again.");
    return res;
}

function showLogin(message) {
    appView.hidden = true;
    headerUser.hidden = true;
    loginView.hidden = false;
    loginError.hidden = !message;
    loginError.textContent = message || "";
    document.getElementById("username").focus();
}

function showApp(user) {
    loginView.hidden = true;
    appView.hidden = false;
    headerUser.hidden = false;
    userLabel.textContent = user.username + " (" + user.role + ")";
    // A "viewer" only reads: buttons and the form that change data are hidden (the server enforces this too).
    document.body.classList.toggle("role-viewer", user.role !== "admin");
    loadProducts();
}

function actionButton(label, className, onClick) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "button button-small " + className;
    button.textContent = label;
    button.addEventListener("click", onClick);
    return button;
}

function renderProducts(products) {
    currentProducts = products;
    tableBody.innerHTML = "";

    if (products.length === 0) {
        tableBody.innerHTML =
            '<tr><td colspan="11" class="empty-row">No products found.</td></tr>';
    } else {
        products.forEach(p => {
            const row = document.createElement("tr");

            // textContent keeps user-provided values safe.
            [p.product_id, p.sku, p.product_name, p.category, p.supplier,
             "RM " + Number(p.unit_price).toFixed(2), p.stock_quantity, p.reorder_level
            ].forEach(value => {
                const td = document.createElement("td");
                td.textContent = value;
                row.appendChild(td);
            });

            const statusTd = document.createElement("td");
            const badge = document.createElement("span");
            badge.className = "status " + statusClass(p.stock_status);
            badge.textContent = p.stock_status;
            statusTd.appendChild(badge);
            row.appendChild(statusTd);

            const imageTd = document.createElement("td");
            imageTd.className = "actions";
            if (p.has_image) imageTd.appendChild(actionButton("View", "button-secondary", () => viewImage(p)));
            imageTd.appendChild(actionButton(p.has_image ? "Replace" : "Upload", "button-secondary admin-only", () => chooseImage(p)));
            row.appendChild(imageTd);

            const actionsTd = document.createElement("td");
            actionsTd.className = "actions admin-only";
            actionsTd.appendChild(actionButton("Edit", "button-secondary", () => startEdit(p.product_id)));
            actionsTd.appendChild(actionButton("Delete", "button-danger", () => deleteProduct(p)));
            row.appendChild(actionsTd);

            tableBody.appendChild(row);
        });
    }

    recordCount.textContent =
        products.length + (products.length === 1 ? " record" : " records");
}

// READ: GET /api/products
async function loadProducts() {
    try {
        const res = await api("/api/products");
        if (res.status === 401) return;
        if (!res.ok) throw new Error("Bad response");
        renderProducts(await res.json());
    } catch (error) {
        showFeedback("Cannot reach the server.", "error");
    }
}

// Switch the form between "add" and "edit" mode.
function setEditMode(product) {
    editingId = product ? product.product_id : null;
    formTitle.textContent = product ? "Edit Product #" + product.product_id : "Add New Product";
    submitBtn.textContent = product ? "Save Changes" : "Add Product";
    resetBtn.textContent  = product ? "Cancel" : "Clear";
}

function startEdit(id) {
    const product = currentProducts.find(p => p.product_id === id);
    if (!product) return;

    productForm.reset();                    // also leaves any previous edit mode
    ["sku", "product_name", "category", "supplier",
     "unit_price", "stock_quantity", "reorder_level"
    ].forEach(name => { productForm.elements[name].value = product[name]; });

    setEditMode(product);
    feedback.hidden = true;
    productForm.scrollIntoView({ behavior: "smooth", block: "center" });
    productForm.elements.sku.focus({ preventScroll: true });
}

// CREATE (POST) or UPDATE (PUT), depending on the mode.
productForm.addEventListener("submit", async event => {
    event.preventDefault();

    const data = Object.fromEntries(new FormData(productForm).entries());
    const isEdit = editingId !== null;

    try {
        const res = await api(isEdit ? "/api/products/" + editingId : "/api/products", {
            method: isEdit ? "PUT" : "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(data)
        });

        const result = await res.json();

        if (!res.ok) {
            const detail = Array.isArray(result.details)
                ? result.details.join(" ")
                : result.error;
            showFeedback(detail || "Request failed.", "error");
            if (res.status === 404 && isEdit) { productForm.reset(); await loadProducts(); }
            return;
        }

        productForm.reset();
        showFeedback(result.message + " " + result.product.product_name + (isEdit ? " saved." : " added."), "success");
        await loadProducts();
    } catch (error) {
        showFeedback("Cannot reach the server.", "error");
    }
});

// DELETE: DELETE /api/products/:id
async function deleteProduct(product) {
    const ok = window.confirm(
        'Delete "' + product.product_name + '" (' + product.sku + ")?\nIts stock history will be deleted too.");
    if (!ok) return;

    try {
        const res = await api("/api/products/" + product.product_id, { method: "DELETE" });
        const result = await res.json();

        if (!res.ok) {
            showFeedback(result.error || "Request failed.", "error");
            if (res.status === 404) await loadProducts();   // already gone: refresh the table
            return;
        }

        if (editingId === product.product_id) productForm.reset();
        showFeedback(result.message + " " + result.product.product_name + " removed.", "success");
        await loadProducts();
    } catch (error) {
        showFeedback("Cannot reach the server.", "error");
    }
}

// IMAGE UPLOAD: PUT /api/products/:id/image (the file is sent as the request body)
function chooseImage(product) {
    imageTarget = product;
    imageInput.value = "";
    imageInput.click();
}

imageInput.addEventListener("change", async () => {
    const file = imageInput.files[0];
    const product = imageTarget;
    if (!file || !product) return;

    // Quick checks for a friendly message; the server checks again.
    if (!IMAGE_TYPES.includes(file.type)) { showFeedback("Choose a JPEG, PNG or WebP image.", "error"); return; }
    if (file.size > MAX_IMAGE_BYTES) { showFeedback("The image must be 2 MB or smaller.", "error"); return; }

    try {
        const res = await api("/api/products/" + product.product_id + "/image", {
            method: "PUT",
            headers: { "Content-Type": file.type },
            body: file
        });
        const result = await res.json();
        if (!res.ok) { showFeedback(result.error || "Upload failed.", "error"); return; }

        showFeedback(result.message + " Photo saved for " + product.product_name + ".", "success");
        await loadProducts();
    } catch (error) {
        showFeedback("Cannot reach the server.", "error");
    }
});

// IMAGE RETRIEVAL: the server redirects to a temporary signed link of the private bucket.
function viewImage(product) {
    dialogTitle.textContent = product.product_name + " (" + product.sku + ")";
    dialogImg.src = "/api/products/" + product.product_id + "/image?t=" + Date.now();
    imageDialog.showModal();
}

document.getElementById("dialogClose").addEventListener("click", () => imageDialog.close());
imageDialog.addEventListener("close", () => { dialogImg.removeAttribute("src"); });

// "Clear" / "Cancel" returns the form to add mode.
productForm.addEventListener("reset", () => {
    feedback.hidden = true;
    setEditMode(null);
});

// LOGIN: POST /api/login. The server answers with a session cookie that JavaScript cannot read.
loginForm.addEventListener("submit", async event => {
    event.preventDefault();
    try {
        const res = await fetch("/api/login", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                username: loginForm.elements.username.value,
                password: loginForm.elements.password.value
            })
        });
        const result = await res.json();
        loginForm.reset();
        if (!res.ok) { showLogin(result.error || "Login failed."); return; }
        showApp(result);
    } catch (error) {
        showLogin("Cannot reach the server.");
    }
});

document.getElementById("logoutBtn").addEventListener("click", async () => {
    await fetch("/api/logout", { method: "POST" }).catch(() => {});
    productForm.reset();
    tableBody.innerHTML = "";
    showLogin();
});

// When the page opens: continue an existing session, or ask for a login.
(async () => {
    try {
        const res = await fetch("/api/session");
        if (res.ok) showApp(await res.json()); else showLogin();
    } catch (error) {
        showLogin("Cannot reach the server.");
    }
})();
