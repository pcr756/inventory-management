"""
Tests for restocking API endpoints.
"""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

import pytest

import main


@pytest.fixture(autouse=True)
def clear_restock_orders():
    """Submitted orders live in a module-level list, so reset it to keep tests independent."""
    main.restock_orders.clear()
    yield
    main.restock_orders.clear()


def get_plan(client, budget):
    response = client.get(f"/api/restocking/recommendations?budget={budget}")
    assert response.status_code == 200
    return response.json()


class TestRestockRecommendations:
    """Test suite for budget-based recommendations."""

    @pytest.mark.parametrize("budget", [0, 8, 100, 1875, 2000.5, 4000, 100000])
    def test_plan_stays_within_budget(self, client, budget):
        """Test that totals add up and never exceed the budget."""
        plan = get_plan(client, budget)
        line_sum = sum(i["recommended_quantity"] * i["unit_cost"] for i in plan["items"])
        assert abs(plan["total_cost"] - line_sum) < 0.01
        assert plan["total_cost"] <= budget
        assert abs(plan["total_cost"] + plan["remaining_budget"] - budget) < 0.01

    def test_large_budget_covers_all_rising_items(self, client, monkeypatch):
        """Test that, with no stock, every item with rising demand is covered and no others."""
        monkeypatch.setattr(main, "inventory_items", [])
        plan = get_plan(client, 100000)
        rising = {
            f["item_sku"]: f["forecasted_demand"] - f["current_demand"]
            for f in client.get("/api/demand").json()
            if f["forecasted_demand"] > f["current_demand"]
        }
        assert {i["sku"]: i["recommended_quantity"] for i in plan["items"]} == rising
        assert plan["total_cost"] == plan["full_restock_cost"]

    @pytest.mark.parametrize("on_hand,expected", [
        (0, 150),    # No stock: order the full growth (300 -> 450)
        (300, 150),  # Stock covers current demand only: the growth is still needed
        (400, 50),   # Stock covers part of the growth
        (450, 0),    # Stock covers the whole forecast
        (900, 0),    # Surplus stock never gives a negative quantity
    ])
    def test_stock_on_hand_reduces_need(self, client, monkeypatch, on_hand, expected):
        """Test that only growth not covered by stock is recommended."""
        monkeypatch.setattr(main, "inventory_items", [{"sku": "WDG-001", "quantity_on_hand": on_hand}])
        quantities = {i["sku"]: i["recommended_quantity"] for i in get_plan(client, 100000)["items"]}
        assert quantities.get("WDG-001", 0) == expected

    def test_well_stocked_item_is_not_recommended(self, client):
        """Test with real data that PSU-501, whose stock exceeds its forecast, is left out."""
        assert "PSU-501" not in [i["sku"] for i in get_plan(client, 100000)["items"]]

    def test_items_ranked_by_growth(self, client):
        """Test that the highest percentage growth comes first."""
        growth = [i["growth_percent"] for i in get_plan(client, 100000)["items"]]
        assert growth == sorted(growth, reverse=True)

    def test_partial_quantity_when_budget_runs_short(self, client):
        """Test that the top item is partly filled when the budget can't cover it."""
        plan = get_plan(client, 100)
        assert plan["items"][0]["sku"] == "WDG-001"
        assert plan["items"][0]["recommended_quantity"] == 8
        assert plan["items"][0]["needed_quantity"] == 150

    def test_unaffordable_item_is_skipped_for_cheaper_one(self, client):
        """Test that a lower-ranked item is used when the top one costs too much."""
        assert [i["sku"] for i in get_plan(client, 10)["items"]] == ["GSK-203"]

    def test_exact_budget_buys_full_quantity(self, client):
        """Test that the exact full cost covers everything, with no rounding loss."""
        full = get_plan(client, 0)["full_restock_cost"]
        plan = get_plan(client, full)
        assert plan["total_cost"] == full
        assert plan["remaining_budget"] == 0

    def test_zero_budget_returns_no_items(self, client):
        """Test that a zero budget gives no recommendations."""
        assert get_plan(client, 0)["items"] == []

    @pytest.mark.parametrize("query", ["", "?budget=-1", "?budget=abc", "?budget=inf", "?budget=nan"])
    def test_invalid_budget(self, client, query):
        """Test that a missing or invalid budget is rejected."""
        assert client.get(f"/api/restocking/recommendations{query}").status_code == 422


class TestRestockOrders:
    """Test suite for submitting and listing restocking orders."""

    def test_submit_recommended_order(self, client):
        """Test submitting a plan exactly as recommended."""
        plan = get_plan(client, 3000)
        items = [{"sku": i["sku"], "quantity": i["recommended_quantity"]} for i in plan["items"]]
        response = client.post("/api/restocking/orders", json={"budget": 3000, "items": items})
        assert response.status_code == 201

        order = response.json()
        assert order["status"] == "Submitted"
        assert order["total_value"] == plan["total_cost"]
        assert client.get("/api/restocking/orders").json() == [order]

    def test_ordered_quantity_is_not_recommended_again(self, client):
        """Test that a partial order reduces the remaining need and full restock cost."""
        before = get_plan(client, 100000)
        client.post("/api/restocking/orders", json={"budget": 1000, "items": [{"sku": "WDG-001", "quantity": 60}]})
        after = get_plan(client, 100000)
        assert next(i for i in after["items"] if i["sku"] == "WDG-001")["needed_quantity"] == 90
        assert abs(before["full_restock_cost"] - after["full_restock_cost"] - 60 * 12.5) < 0.01

    def test_nothing_recommended_after_ordering_everything(self, client):
        """Test that ordering the full plan leaves nothing to restock."""
        items = [{"sku": i["sku"], "quantity": i["recommended_quantity"]} for i in get_plan(client, 100000)["items"]]
        client.post("/api/restocking/orders", json={"budget": 100000, "items": items})
        plan = get_plan(client, 100000)
        assert plan["items"] == []
        assert plan["full_restock_cost"] == 0

    def test_simultaneous_orders_get_unique_numbers(self, client):
        """Test that orders submitted at the same time never share an id or number."""
        body = {"budget": 100, "items": [{"sku": "GSK-203", "quantity": 1}]}
        with ThreadPoolExecutor(max_workers=10) as pool:
            created = list(pool.map(lambda _: client.post("/api/restocking/orders", json=body).json(), range(50)))
        assert len({o["id"] for o in created}) == 50
        assert len({o["order_number"] for o in created}) == 50

    def test_lead_time_is_slowest_item(self, client):
        """Test that lead time and expected delivery follow the slowest item."""
        order = client.post("/api/restocking/orders", json={
            "budget": 1000,
            "items": [{"sku": "FLT-405", "quantity": 1}, {"sku": "CTL-330", "quantity": 1}]
        }).json()
        assert order["lead_time_days"] == max(i["lead_time_days"] for i in order["items"]) == 21
        delta = datetime.fromisoformat(order["expected_delivery"]) - datetime.fromisoformat(order["order_date"])
        assert delta.days == 21

    def test_orders_listed_newest_first(self, client):
        """Test order numbering and sort order."""
        body = {"budget": 100, "items": [{"sku": "GSK-203", "quantity": 1}]}
        first = client.post("/api/restocking/orders", json=body).json()
        second = client.post("/api/restocking/orders", json=body).json()
        listed = client.get("/api/restocking/orders").json()
        assert [o["id"] for o in listed] == [second["id"], first["id"]]
        assert first["order_number"] != second["order_number"]

    def test_customer_orders_are_unaffected(self, client):
        """Test that restocking orders don't leak into sales orders or dashboard totals."""
        before = (client.get("/api/orders").json(), client.get("/api/dashboard/summary").json())
        client.post("/api/restocking/orders", json={"budget": 100, "items": [{"sku": "GSK-203", "quantity": 1}]})
        assert (client.get("/api/orders").json(), client.get("/api/dashboard/summary").json()) == before

    @pytest.mark.parametrize("body,status", [
        ({"budget": 10, "items": [{"sku": "GSK-203", "quantity": 2}]}, 400),
        ({"budget": 10, "items": [{"sku": "NOPE-999", "quantity": 1}]}, 404),
        ({"budget": 10, "items": []}, 422),
        ({"budget": 10, "items": [{"sku": "GSK-203", "quantity": 0}]}, 422),
        ({"budget": 10, "items": [{"sku": "GSK-203", "quantity": -1}]}, 422),
    ])
    def test_invalid_orders_rejected(self, client, body, status):
        """Test that invalid orders are rejected and nothing is stored."""
        assert client.post("/api/restocking/orders", json=body).status_code == status
        assert client.get("/api/restocking/orders").json() == []
