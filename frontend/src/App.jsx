import Zakat from "./pages/Zakat";
import { Navigate, Route, Routes } from "react-router-dom";
import { useAuth } from "./lib/auth";
import Layout from "./components/Layout";
import { Spinner, Toaster } from "./components/ui";
import { Login, Signup, ForgotPassword, ResetPassword, VerifyEmail } from "./pages/Auth";
import Dashboard from "./pages/Dashboard";
import { CustomerList, CustomerForm, CustomerDetail } from "./pages/Customers";
import { ItemList, ItemForm, ItemDetail } from "./pages/Items";
import { InvoiceList, InvoiceForm, InvoiceView } from "./pages/Invoices";
import { PaymentList, PaymentForm, PaymentView } from "./pages/Payments";
import { QuoteList, QuoteForm, QuoteView } from "./pages/Quotes";
import { SalesOrderList, SalesOrderForm, SalesOrderView } from "./pages/SalesOrders";
import { CreditNoteList, CreditNoteForm, CreditNoteView } from "./pages/CreditNotes";
import { VendorList, VendorForm, VendorDetail } from "./pages/Vendors";
import { BillList, BillForm, BillView } from "./pages/Bills";
import { VendorPaymentList, VendorPaymentForm, VendorPaymentView } from "./pages/VendorPayments";
import { ExpenseList, ExpenseForm } from "./pages/Expenses";
import { AccountList, AccountDetail } from "./pages/Accounts";
import { LedgerList } from "./pages/Ledgers";
import { JournalList, JournalForm, JournalView } from "./pages/Journals";
import { ReportsHome, ReportPage } from "./pages/Reports";
import { AdjustmentList, AdjustmentForm, AdjustmentView } from "./pages/InventoryAdjustments";
import { RecurringList, RecurringView } from "./pages/Recurring";
import { UsersPage, AcceptInvite } from "./pages/Users";
import { ProjectList, ProjectForm, ProjectView, Timesheet } from "./pages/Projects";
import { BudgetList, BudgetForm, BudgetView } from "./pages/Budgets";
import { AssetList, AssetForm, AssetView } from "./pages/FixedAssets";
import { Locations } from "./pages/Locations";
import { Currencies } from "./pages/Currencies";
import { Import } from "./pages/Import";
import { ShopifyOrders } from "./pages/ShopifyOrders";
import { ShopifySettings } from "./pages/ShopifySettings";
import { PackageTypes } from "./pages/PackageTypes";
import { ShippingCalculator } from "./pages/ShippingCalculator";
import { Inventory } from "./pages/Inventory";
import StockRoom from "./pages/StockRoom";
import { ReturnScan } from "./pages/ReturnScan";
import { AwbScan } from "./pages/AwbScan";
import { Manifests } from "./pages/Manifests";
import { BankEmailImport } from "./pages/BankEmailImport";
import { CodPending } from "./pages/CodPending";
import { LostShipments } from "./pages/LostShipments";
import { StaffIncentives } from "./pages/StaffIncentives";
import Attendance from "./pages/Attendance";
import CustomerApp from "./pages/CustomerApp";
import JourneyBuilder from "./pages/JourneyBuilder";
import StoreCredit from "./pages/StoreCredit";
import TrackingPage from "./pages/TrackingPage";
import WebPush from "./pages/WebPush";
import EmailDesigner from "./pages/EmailDesigner";
import { CourierCharges } from "./pages/CourierCharges";
import { GstCompliance } from "./pages/GstCompliance";
import { GstReturns } from "./pages/GstReturns";
import { GstReconcile } from "./pages/GstReconcile";
import { TransferList, TransferForm, TransferView } from "./pages/TransferOrders";
import { DocForm } from "./components/SalesDoc";
import { KINDS } from "./lib/docKinds";
import { PurchaseOrderList, PurchaseOrderForm, PurchaseOrderView } from "./pages/PurchaseOrders";
import { VendorCreditList, VendorCreditForm, VendorCreditView } from "./pages/VendorCredits";
import { BankingHome, BankAccountPage } from "./pages/Banking";
import { BankRules } from "./pages/BankRules";
import Settings from "./pages/Settings";
import ComingSoon from "./pages/ComingSoon";
import Superadmin from "./pages/Superadmin";
import Itc from "./pages/Itc";
import AmazonSales, { FlipkartSales, PepperfrySales } from "./pages/AmazonSales";
import PaymentLinks from "./pages/PaymentLinks";
import AmazonSettings from "./pages/AmazonSettings";
import FlipkartSettings from "./pages/FlipkartSettings";
import AbandonedCheckouts from "./pages/AbandonedCheckouts";
import NewStoreOrder from "./pages/NewStoreOrder";
import Tickets, { TicketDetail } from "./pages/Tickets";
import Privacy from "./pages/Privacy";
import Sellers from "./pages/Sellers";
import SellerPortal from "./pages/SellerPortal";
import Security from "./pages/Security";
import Account from "./pages/Account";
import Inbox from "./pages/Inbox";
import InboxTeam from "./pages/InboxTeam";
import { Integrations, Automations, Campaigns, AutoReplies, AbandonedCarts, Journeys, AiTraining, Segments } from "./pages/Marketing";
import { Contacts, Templates } from "./pages/MarketingContacts";

function Private({ children }) {
  const { loading, user } = useAuth();
  if (loading) return <Spinner />;
  return user ? children : <Navigate to="/login" replace />;
}

function PublicOnly({ children }) {
  const { loading, user } = useAuth();
  if (loading) return <Spinner />;
  return user ? <Navigate to="/" replace /> : children;
}

const SOON = [];

export default function App() {
  return (
    <>
      <Routes>
        <Route path="/login" element={<PublicOnly><Login /></PublicOnly>} />
        <Route path="/seller/login" element={<PublicOnly><Login seller /></PublicOnly>} />
        <Route path="/seller/forgot-password" element={<ForgotPassword seller />} />
        <Route path="/seller/reset-password/:id/:token" element={<ResetPassword seller />} />
        <Route path="/signup" element={<PublicOnly><Signup /></PublicOnly>} />
        <Route path="/privacy" element={<Privacy />} />
        <Route path="/forgot-password" element={<ForgotPassword />} />
        <Route path="/reset-password/:id/:token" element={<ResetPassword />} />
        <Route path="/verify/:id/:token" element={<VerifyEmail />} />
        <Route path="/invite/:id/:token" element={<AcceptInvite />} />

        <Route element={<Private><Layout /></Private>}>
          <Route index element={<Dashboard />} />
          <Route path="customers" element={<CustomerList />} />
          <Route path="customers/new" element={<CustomerForm />} />
          <Route path="customers/:id" element={<CustomerDetail />} />
          <Route path="customers/:id/edit" element={<CustomerForm />} />
          <Route path="items" element={<ItemList />} />
          <Route path="items/new" element={<ItemForm />} />
          <Route path="items/:id" element={<ItemDetail />} />
          <Route path="items/:id/edit" element={<ItemForm />} />
          <Route path="recurring-invoices" element={<RecurringList kind="invoice" />} />
          <Route path="recurring-invoices/new" element={<DocForm kind={KINDS.invoice} recurring key="rec-invoice" />} />
          <Route path="recurring-invoices/:id" element={<RecurringView kind="invoice" />} />
          <Route path="recurring-invoices/:id/edit" element={<DocForm kind={KINDS.invoice} recurring key="rec-invoice" />} />
          <Route path="recurring-bills" element={<RecurringList kind="bill" />} />
          <Route path="recurring-bills/new" element={<DocForm kind={KINDS.bill} recurring key="rec-bill" />} />
          <Route path="recurring-bills/:id" element={<RecurringView kind="bill" />} />
          <Route path="recurring-bills/:id/edit" element={<DocForm kind={KINDS.bill} recurring key="rec-bill" />} />
          <Route path="recurring-expenses" element={<RecurringList kind="expense" />} />
          <Route path="recurring-expenses/new" element={<ExpenseForm recurring key="rec-exp" />} />
          <Route path="recurring-expenses/:id" element={<RecurringView kind="expense" />} />
          <Route path="recurring-expenses/:id/edit" element={<ExpenseForm recurring key="rec-exp" />} />
          <Route path="locations" element={<Locations />} />
          <Route path="currencies" element={<Currencies />} />
          <Route path="import" element={<Import />} />
          <Route path="shopify-orders" element={<ShopifyOrders />} />
          <Route path="shopify-orders/new" element={<NewStoreOrder />} />
          <Route path="shopify-settings" element={<ShopifySettings />} />
          <Route path="package-types" element={<PackageTypes />} />
          <Route path="shipping-calculator" element={<ShippingCalculator />} />
          <Route path="inventory" element={<Inventory />} />
          <Route path="stock-room" element={<StockRoom />} />
          <Route path="returns-scan" element={<ReturnScan />} />
          <Route path="awb-scan" element={<AwbScan />} />
          <Route path="manifests" element={<Manifests />} />
          <Route path="cod-pending" element={<CodPending />} />
          <Route path="lost-shipments" element={<LostShipments />} />
          <Route path="staff-incentives" element={<StaffIncentives />} />
          <Route path="attendance" element={<Attendance />} />
          <Route path="customer-app" element={<CustomerApp />} />
          <Route path="courier-charges" element={<CourierCharges />} />
          <Route path="no-access" element={<div className="card center no-access"><h3>No pages to show</h3><p className="muted">Your role doesn't include any part of the app yet. Ask an admin.</p></div>} />
          <Route path="gst" element={<GstReturns />} />
          <Route path="gst/reconcile" element={<GstReconcile />} />
          <Route path="itc" element={<Itc />} />
          <Route path="payment-links" element={<PaymentLinks />} />
          <Route path="amazon" element={<AmazonSales />} />
          <Route path="flipkart-sales" element={<FlipkartSales />} />
          <Route path="pepperfry-sales" element={<PepperfrySales />} />
          <Route path="amazon-settings" element={<AmazonSettings />} />
          <Route path="flipkart-settings" element={<FlipkartSettings />} />
          <Route path="abandoned-checkouts" element={<AbandonedCheckouts />} />
          <Route path="e-invoices" element={<GstCompliance tab="einvoice" />} />
          <Route path="e-way-bills" element={<GstCompliance tab="eway" />} />
          <Route path="transfer-orders" element={<TransferList />} />
          <Route path="transfer-orders/new" element={<TransferForm />} />
          <Route path="transfer-orders/:id" element={<TransferView />} />
          <Route path="transfer-orders/:id/edit" element={<TransferForm />} />
          <Route path="fixed-assets" element={<AssetList />} />
          <Route path="fixed-assets/new" element={<AssetForm />} />
          <Route path="fixed-assets/:id" element={<AssetView />} />
          <Route path="fixed-assets/:id/edit" element={<AssetForm />} />
          <Route path="budgets" element={<BudgetList />} />
          <Route path="budgets/new" element={<BudgetForm />} />
          <Route path="budgets/:id" element={<BudgetView />} />
          <Route path="budgets/:id/edit" element={<BudgetForm />} />
          <Route path="projects" element={<ProjectList />} />
          <Route path="projects/new" element={<ProjectForm />} />
          <Route path="projects/:id" element={<ProjectView />} />
          <Route path="projects/:id/edit" element={<ProjectForm />} />
          <Route path="timesheet" element={<Timesheet />} />
          <Route path="inventory-adjustments" element={<AdjustmentList />} />
          <Route path="inventory-adjustments/new" element={<AdjustmentForm />} />
          <Route path="inventory-adjustments/:id" element={<AdjustmentView />} />
          <Route path="inventory-adjustments/:id/edit" element={<AdjustmentForm />} />
          <Route path="invoices" element={<InvoiceList />} />
          <Route path="invoices/new" element={<InvoiceForm />} />
          <Route path="invoices/:id" element={<InvoiceView />} />
          <Route path="invoices/:id/edit" element={<InvoiceForm />} />
          <Route path="quotes" element={<QuoteList />} />
          <Route path="quotes/new" element={<QuoteForm />} />
          <Route path="quotes/:id" element={<QuoteView />} />
          <Route path="quotes/:id/edit" element={<QuoteForm />} />
          <Route path="sales-orders" element={<SalesOrderList />} />
          <Route path="sales-orders/new" element={<SalesOrderForm />} />
          <Route path="sales-orders/:id" element={<SalesOrderView />} />
          <Route path="sales-orders/:id/edit" element={<SalesOrderForm />} />
          <Route path="credit-notes" element={<CreditNoteList />} />
          <Route path="credit-notes/new" element={<CreditNoteForm />} />
          <Route path="credit-notes/:id" element={<CreditNoteView />} />
          <Route path="credit-notes/:id/edit" element={<CreditNoteForm />} />
          <Route path="vendors" element={<VendorList />} />
          <Route path="vendors/new" element={<VendorForm />} />
          <Route path="vendors/:id" element={<VendorDetail />} />
          <Route path="vendors/:id/edit" element={<VendorForm />} />
          <Route path="bills" element={<BillList />} />
          <Route path="bills/new" element={<BillForm />} />
          <Route path="bills/:id" element={<BillView />} />
          <Route path="bills/:id/edit" element={<BillForm />} />
          <Route path="payments-made" element={<VendorPaymentList />} />
          <Route path="payments-made/new" element={<VendorPaymentForm />} />
          <Route path="payments-made/:id/edit" element={<VendorPaymentForm key="payments-made-edit" />} />
          <Route path="payments-made/:id" element={<VendorPaymentView />} />
          <Route path="expenses" element={<ExpenseList />} />
          <Route path="expenses/new" element={<ExpenseForm />} />
          <Route path="expenses/:id/edit" element={<ExpenseForm />} />
          <Route path="chart-of-accounts" element={<AccountList />} />
          <Route path="sales-ledgers" element={<LedgerList kind="sales" key="sales" />} />
          <Route path="purchase-ledgers" element={<LedgerList kind="purchase" key="purchase" />} />
          <Route path="chart-of-accounts/:code" element={<AccountDetail />} />
          <Route path="journals" element={<JournalList />} />
          <Route path="journals/new" element={<JournalForm />} />
          <Route path="journals/:id" element={<JournalView />} />
          <Route path="journals/:id/edit" element={<JournalForm />} />
          <Route path="reports" element={<ReportsHome />} />
          <Route path="reports/:key" element={<ReportPage />} />
          <Route path="purchase-orders" element={<PurchaseOrderList />} />
          <Route path="purchase-orders/new" element={<PurchaseOrderForm />} />
          <Route path="purchase-orders/:id" element={<PurchaseOrderView />} />
          <Route path="purchase-orders/:id/edit" element={<PurchaseOrderForm />} />
          <Route path="vendor-credits" element={<VendorCreditList />} />
          <Route path="vendor-credits/new" element={<VendorCreditForm />} />
          <Route path="vendor-credits/:id" element={<VendorCreditView />} />
          <Route path="vendor-credits/:id/edit" element={<VendorCreditForm />} />
          <Route path="banking" element={<BankingHome />} />
          <Route path="banking/rules" element={<BankRules />} />
          <Route path="banking/email-import" element={<BankEmailImport />} />
          <Route path="banking/:code" element={<BankAccountPage />} />
          <Route path="payments" element={<PaymentList />} />
          <Route path="payments/new" element={<PaymentForm />} />
          <Route path="payments/:id/edit" element={<PaymentForm key="payments-edit" />} />
          <Route path="payments/:id" element={<PaymentView />} />
          <Route path="settings" element={<Settings />} />
          <Route path="users" element={<UsersPage />} />
          <Route path="security" element={<Security />} />
          <Route path="zakat" element={<Zakat />} />
          <Route path="zv" element={<Zakat />} />
          <Route path="account" element={<Account />} />
          <Route path="superadmin" element={<Superadmin />} />
          <Route path="sellers" element={<Sellers />} />
          <Route path="seller" element={<SellerPortal />} />
          <Route path="tickets" element={<Tickets />} />
          <Route path="tickets/:id" element={<TicketDetail />} />
          <Route path="inbox" element={<Inbox />} />
          <Route path="inbox/team" element={<InboxTeam />} />
          <Route path="marketing" element={<Navigate to="/marketing/campaigns" replace />} />
          <Route path="marketing/integrations" element={<Integrations />} />
          <Route path="marketing/automations" element={<Automations />} />
          <Route path="marketing/campaigns" element={<Campaigns />} />
          <Route path="marketing/segments" element={<Segments />} />
          <Route path="marketing/auto-replies" element={<AutoReplies />} />
          <Route path="marketing/abandoned-carts" element={<AbandonedCarts />} />
          <Route path="marketing/ai-training" element={<AiTraining />} />
          <Route path="marketing/journeys" element={<Journeys />} />
          <Route path="marketing/journey-builder" element={<JourneyBuilder />} />
          <Route path="marketing/store-credit" element={<StoreCredit />} />
          <Route path="marketing/tracking-page" element={<TrackingPage />} />
          <Route path="marketing/web-push" element={<WebPush />} />
          <Route path="marketing/email" element={<EmailDesigner />} />
          <Route path="marketing/contacts" element={<Contacts />} />
          <Route path="marketing/templates" element={<Templates />} />
          {SOON.map((p) => (
            <Route key={p} path={p.slice(1)} element={<ComingSoon />} />
          ))}
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
      <Toaster />
    </>
  );
}
