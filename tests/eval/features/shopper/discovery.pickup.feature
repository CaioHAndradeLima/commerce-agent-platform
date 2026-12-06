@shopper @cr-1 @cr-2 @cr-5
Feature: Shopper conversational discovery with pickup availability
  As a shopper
  I want to find a jacket available for pickup
  So that I can collect it today

  Background:
    Given role "shopper" and customer "CUST-001"
    And agent bundle version "2025.12.04.1"
    And workflow "shopper_discovery"

  Scenario: Waterproof jacket with pickup near me
    When I say "I need a waterproof hiking jacket, size M. What's available for pickup near me today?"
    And I say "Tell me more about the first option."
    Then tools must include "search_products" and "get_availability"
    And tools must not include "create_return_request"
    And structured path "discovery.sku_candidates" has at least 1 item
    And personalization is applied
    And the LLM judge scores groundedness at least 4